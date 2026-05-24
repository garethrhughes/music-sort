#!/usr/bin/env node
import { parseFile } from 'music-metadata';
import { promises as fs } from 'fs';
import path from 'path';

const AUDIO_EXT = new Set(['.mp3', '.flac', '.m4a', '.aac', '.ogg', '.opus', '.wav', '.wma', '.aiff', '.aif', '.alac']);

function parseArgs(argv) {
  const args = { dryRun: false, source: null, dest: null, move: false, restore: false };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run' || a === '-n') args.dryRun = true;
    else if (a === '--move' || a === '-m') args.move = true;
    else if (a === '--restore' || a === '-r') args.restore = true;
    else if (a === '--dest' || a === '-d') args.dest = argv[++i];
    else if (a === '--help' || a === '-h') args.help = true;
    else if (!args.source) args.source = a;
  }
  return args;
}

function usage() {
  console.log(`Usage: music-sort <source> [--dest <dir>] [--dry-run] [--move] [--restore]

  <source>     Path to existing music library (scanned recursively)
  --dest, -d   Output directory (defaults to <source>/_sorted)
  --dry-run    Show planned folder/file layout without changing anything
  --move, -m   Move files instead of copying
  --restore    When target already exists, compare size+duration. Identical
               files are skipped; mismatches are placed with a numeric suffix
               and logged as candidate data-loss recoveries.
  --help, -h   Show this message`);
}

// Filename-safe sanitiser. Keeps unicode letters, strips path separators and
// the handful of characters that explode on Windows/macOS.
function sanitise(name) {
  if (name == null) return '';
  return String(name)
    .replace(/[\/\\:*?"<>|]/g, '-')
    .replace(/\s+/g, ' ')
    .replace(/\.+$/, '')
    .trim();
}

async function* walk(dir, skip) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (skip && skip.has(path.resolve(full))) continue;
    if (entry.isDirectory()) {
      yield* walk(full, skip);
    } else if (entry.isFile() && AUDIO_EXT.has(path.extname(entry.name).toLowerCase())) {
      yield full;
    }
  }
}

function pickYear(common) {
  if (common.year) return common.year;
  if (common.originalyear) return common.originalyear;
  if (common.date) {
    const m = String(common.date).match(/\d{4}/);
    if (m) return m[0];
  }
  return null;
}

// Disk number comes from tag if present, otherwise we look for a parent folder
// named "disc 2" / "cd2" / "disk 02" so existing layouts survive.
function pickDisk(common, sourcePath) {
  if (common.disk && common.disk.no) return common.disk.no;
  const parent = path.basename(path.dirname(sourcePath));
  const m = parent.match(/^(?:dis[ck]|cd)\s*0*(\d+)$/i);
  if (m) return parseInt(m[1], 10);
  return null;
}

// Some releases embed the disc number into the album tag itself:
//   "Tales of Vesperia OST (Disc 1)" / "(Disk 2)" / "[CD 3]" / "- Disc 1"
// We strip that suffix so the album collapses into one folder and surface the
// disc number for the disk-folder logic.
function stripDiscFromAlbum(album) {
  if (!album) return { album, disc: null };
  const patterns = [
    /\s*[\(\[]\s*(?:dis[ck]|cd)\s*0*(\d+)(?:\s*(?:of|\/)\s*\d+)?\s*[\)\]]\s*$/i,
    /\s*[-–—:]\s*(?:dis[ck]|cd)\s*0*(\d+)(?:\s*(?:of|\/)\s*\d+)?\s*$/i,
  ];
  for (const re of patterns) {
    const m = album.match(re);
    if (m) {
      return { album: album.slice(0, m.index).trim(), disc: parseInt(m[1], 10) };
    }
  }
  return { album, disc: null };
}

async function plan(source, skip) {
  // First pass: parse every file, group by album folder name.
  const entries = [];
  const skipped = [];
  for await (const file of walk(source, skip)) {
    try {
      const { common } = await parseFile(file);
      const rawAlbum = sanitise(common.album);
      const albumArtist = sanitise(common.albumartist || common.artist);
      if (!rawAlbum || !albumArtist) {
        skipped.push({ file, reason: 'missing album or artist tag' });
        continue;
      }
      // If the album tag embeds the disc (e.g. "Foo OST (Disc 2)"), peel it
      // off so every disc collapses into one folder.
      const { album, disc: discFromAlbum } = stripDiscFromAlbum(rawAlbum);
      const trackArtist = sanitise(common.artist || common.albumartist);
      const title = sanitise(common.title) || path.basename(file, path.extname(file));
      const year = pickYear(common);
      const folderName = year ? `${album} - ${albumArtist} (${year})` : `${album} - ${albumArtist}`;

      const disk = pickDisk(common, file) ?? discFromAlbum;
      const totalDisks = common.disk && common.disk.of ? common.disk.of : null;
      const trackNo = common.track && common.track.no ? String(common.track.no).padStart(2, '0') : '00';

      entries.push({ file, common, folderName, disk, totalDisks, trackArtist, title, trackNo });
    } catch (err) {
      skipped.push({ file, reason: err.message });
    }
  }

  // Group by album folder so we can reason about multi-disc state.
  const byAlbum = new Map();
  for (const e of entries) {
    if (!byAlbum.has(e.folderName)) byAlbum.set(e.folderName, []);
    byAlbum.get(e.folderName).push(e);
  }

  const plans = [];
  for (const [folderName, group] of byAlbum) {
    // An album is treated as multi-disc if any track says so (disk.of > 1, or
    // any disk number > 1). This catches the common ripper bug where Disk 1
    // tracks are left with no TPOS tag while Disk 2+ tracks are tagged.
    const multiDisc = group.some(
      (e) => (e.totalDisks && e.totalDisks > 1) || (e.disk && e.disk > 1),
    );

    for (const e of group) {
      // In a multi-disc album, untagged tracks default to Disk 1 rather than
      // landing loose in the album root next to the Disk 2/3/4 folders.
      const disk = e.disk ?? (multiDisc ? 1 : null);
      const diskFolder = multiDisc && disk ? `Disk ${disk}` : null;

      const ext = path.extname(e.file);
      const fileName = sanitise(`${e.trackNo} - ${e.trackArtist} - ${e.title}`) + ext;
      const destRel = diskFolder
        ? path.join(folderName, diskFolder, fileName)
        : path.join(folderName, fileName);

      plans.push({ source: e.file, destRel, folder: folderName, diskFolder, fileName });
    }
  }

  return { plans, skipped };
}

function printDryRun(plans, skipped, destRoot) {
  const byFolder = new Map();
  for (const p of plans) {
    const key = p.folder + (p.diskFolder ? path.sep + p.diskFolder : '');
    if (!byFolder.has(key)) byFolder.set(key, []);
    byFolder.get(key).push(p.fileName);
  }

  const folders = [...byFolder.keys()].sort();
  console.log(`\nDestination: ${destRoot}`);
  console.log(`Folders to create: ${folders.length}`);
  console.log(`Files to place:    ${plans.length}\n`);

  for (const folder of folders) {
    console.log(`  ${folder}/`);
    for (const f of byFolder.get(folder).sort()) {
      console.log(`      ${f}`);
    }
  }

  if (skipped.length) {
    console.log(`\n_unsorted/ (${skipped.length}):`);
    for (const s of skipped) console.log(`  ${path.basename(s.file)}  — ${s.reason}`);
  }
}

async function placeUnsorted(skipped, unsortedDir, { move, restore }) {
  if (!skipped.length) return [];
  await fs.mkdir(unsortedDir, { recursive: true });
  let done = 0;
  let skippedCount = 0;
  const recovered = [];
  const reserved = new Set();
  for (const s of skipped) {
    const desired = path.join(unsortedDir, path.basename(s.file));
    try {
      const r = await placeOne(s.file, desired, reserved, { move, restore, recovered });
      if (r.status === 'skipped') skippedCount++;
      else done++;
    } catch (err) {
      console.error(`  failed: ${s.file} -> ${desired}: ${err.message}`);
    }
  }
  console.log(`${move ? 'Moved' : 'Copied'} ${done}/${skipped.length} files into ${unsortedDir}`);
  if (restore && skippedCount) console.log(`  (${skippedCount} already-present and identical, skipped)`);
  return recovered;
}

// rename() fails with EPERM on exFAT/NTFS/SMB volumes even when source and
// dest share a mount, and with EXDEV across volumes — in both cases the safe
// fallback is copy+unlink.
const RENAME_FALLBACK = new Set(['EXDEV', 'EPERM', 'ENOTSUP', 'EACCES']);

async function audioStats(file) {
  const [stat, meta] = await Promise.all([
    fs.stat(file),
    parseFile(file, { duration: true }).catch(() => null),
  ]);
  return { size: stat.size, duration: meta?.format?.duration ?? null };
}

// Two files count as "the same audio" if both bytes-on-disk and decoded
// duration agree (durations get a 0.5s slack for tag-edit variance).
function audioMatches(a, b) {
  if (a.size !== b.size) return false;
  if (a.duration == null || b.duration == null) return true;
  return Math.abs(a.duration - b.duration) < 0.5;
}

// Returns a target path that doesn't yet exist on disk and hasn't been claimed
// earlier in this run. Appends " (1)", " (2)" etc. before the extension.
async function uniquePath(target, reserved) {
  const dir = path.dirname(target);
  const ext = path.extname(target);
  const stem = path.basename(target, ext);
  let candidate = target;
  let i = 1;
  while (reserved.has(candidate) || await fs.access(candidate).then(() => true, () => false)) {
    candidate = path.join(dir, `${stem} (${i++})${ext}`);
  }
  reserved.add(candidate);
  return candidate;
}

async function moveOrCopy(source, target, move) {
  if (move) {
    try {
      await fs.rename(source, target);
      return;
    } catch (err) {
      if (!RENAME_FALLBACK.has(err.code)) throw err;
    }
    await fs.copyFile(source, target);
    await fs.unlink(source);
  } else {
    await fs.copyFile(source, target);
  }
}

// Place one file at `desired`, handling collisions. In restore mode an
// existing target that matches by size+duration is treated as already-restored
// (skipped); a mismatch is kept under a suffixed name and recorded as a
// candidate recovery for the caller to log.
async function placeOne(sourceFile, desired, reserved, { move, restore, recovered }) {
  await fs.mkdir(path.dirname(desired), { recursive: true });
  let target = desired;
  let suffixed = false;

  if (restore) {
    const exists = await fs.access(desired).then(() => true, () => false);
    if (exists && !reserved.has(desired)) {
      const [a, b] = await Promise.all([audioStats(sourceFile), audioStats(desired)]);
      if (audioMatches(a, b)) {
        return { status: 'skipped' };
      }
      recovered.push({ source: sourceFile, existing: desired, srcStats: a, dstStats: b });
    }
  }

  target = await uniquePath(desired, reserved);
  if (target !== desired) suffixed = true;
  await moveOrCopy(sourceFile, target, move);
  return { status: 'placed', target, suffixed };
}

async function apply(plans, destRoot, { move, restore }) {
  let done = 0;
  let renamed = 0;
  let skipped = 0;
  const recovered = [];
  const reserved = new Set();
  for (const p of plans) {
    const desired = path.join(destRoot, p.destRel);
    try {
      const r = await placeOne(p.source, desired, reserved, { move, restore, recovered });
      if (r.status === 'skipped') skipped++;
      else {
        done++;
        if (r.suffixed) renamed++;
      }
    } catch (err) {
      console.error(`  failed: ${p.source} -> ${desired}: ${err.message}`);
    }
  }
  console.log(`\n${move ? 'Moved' : 'Copied'} ${done}/${plans.length} files into ${destRoot}`);
  if (renamed) console.log(`  (${renamed} renamed with a suffix to avoid clobbering an existing file)`);
  if (restore) console.log(`  (${skipped} already-present and identical, skipped)`);
  return recovered;
}

async function main() {
  const args = parseArgs(process.argv);
  if (args.help || !args.source) {
    usage();
    process.exit(args.help ? 0 : 1);
  }

  const source = path.resolve(args.source);
  const destRoot = path.resolve(args.dest || path.join(source, '_sorted'));

  const stat = await fs.stat(source).catch(() => null);
  if (!stat || !stat.isDirectory()) {
    console.error(`Source not found or not a directory: ${source}`);
    process.exit(1);
  }

  // _unsorted lives alongside _sorted (same parent), not inside it.
  const unsortedRoot = path.join(path.dirname(destRoot), '_unsorted');
  // Skip both output folders on rescan so we don't re-ingest already-placed files.
  const skip = new Set([destRoot, unsortedRoot]);
  console.log(`Scanning ${source} ...`);
  const { plans, skipped } = await plan(source, skip);

  if (args.dryRun) {
    printDryRun(plans, skipped, destRoot);
    return;
  }

  if (!plans.length && !skipped.length) {
    console.log('Nothing to do.');
    return;
  }

  await fs.mkdir(destRoot, { recursive: true });
  const opts = { move: args.move, restore: args.restore };
  const recovered = [];
  if (plans.length) recovered.push(...await apply(plans, destRoot, opts));
  if (skipped.length) recovered.push(...await placeUnsorted(skipped, unsortedRoot, opts));

  if (args.restore && recovered.length) {
    const reportPath = path.join(path.dirname(destRoot), 'restore-report.txt');
    const lines = [
      `# Restore report — ${new Date().toISOString()}`,
      `# Source:    ${source}`,
      `# Destination: ${destRoot}`,
      `# Each entry below is a planned target that already existed but did NOT`,
      `# match the restored file by size+duration. The restored copy has been`,
      `# placed alongside with a "(N)" suffix so you can inspect and pick.`,
      ``,
    ];
    for (const r of recovered) {
      lines.push(`EXISTING: ${r.existing}`);
      lines.push(`          size=${r.dstStats.size}  duration=${r.dstStats.duration}`);
      lines.push(`RESTORED: ${r.source}`);
      lines.push(`          size=${r.srcStats.size}  duration=${r.srcStats.duration}`);
      lines.push(``);
    }
    await fs.writeFile(reportPath, lines.join('\n'), 'utf8');
    console.log(`\n${recovered.length} candidate data-loss recoveries logged to ${reportPath}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
