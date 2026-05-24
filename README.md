# music-sort

Reorganises a music library into:

```
Album - Artist (Year)/
    01 - Artist - Title.mp3
    02 - Artist - Title.mp3
```

Multi-disc albums nest one level deeper:

```
Album - Artist (Year)/
    Disk 1/
        01 - Artist - Title.flac
    Disk 2/
        01 - Artist - Title.flac
```

It reads ID3 / Vorbis / MP4 tags via `music-metadata`, so the existing folder
layout doesn't matter — nested "Artist/Album" trees get flattened onto a single
top-level folder per album.

## Install

```sh
npm install
```

Requires Node 18+.

## Use

```sh
# Preview the layout without touching anything
node index.js /path/to/library --dry-run

# Copy into ./sorted
node index.js /path/to/library --dest /path/to/sorted

# Move instead of copy (in-place reorganise)
node index.js /path/to/library --dest /path/to/sorted --move
```

If `--dest` is omitted, output goes to `<source>/_sorted`.

Files with no album or artist tag are listed under "Skipped" and left alone.
