# Reading a project

`readProject` takes the path of a Premiere Pro project and answers with every file it uses, where each one is on this disk, and what it uses that isn't a file. It sends nothing. The window shows the person the whole answer before anything leaves the computer.

## Every way this can go wrong

Written before the code. Each line says what the reader does about it.

### The project file is hostile or broken

- **Decompression bomb.** The file is read as a stream. It stops at 4 GiB of XML and never holds more than the text it is still reading.
- **Entity expansion, external entities.** `<!DOCTYPE` is refused. Only the five XML names and numeric references are decoded.
- **Endless nesting, markup or records.** Depth, tag length, elements, records and kept text all have limits. The worst file we built keeps the reader busy for about 25 seconds in constant memory, without blocking the event loop, and can be interrupted. Text past its limit is reported as unread when it could have named something.
- **Cut short, not XML, not Premiere.** A typed failure. A partial list is never returned, because it would look complete.
- **A path to something private** (`~/.ssh/id_rsa`). A stored path is a claim. Every file says whether it is in the project's folder, on its drive or elsewhere, judged after symlinks, and whether its type is one an editor uses.
- **A path that acts when touched.** On Windows, looking at `\\server\share` signs in to that server and hands it a password hash. A share is only touched when the project itself is on it. Devices, pipes, `/dev`, `/proc` and automount folders are never touched.
- **A path to a folder, pipe or device.** Only regular files count as found.
- **Reading what it points at.** Files are looked up, never opened.

### A file is there and we say it's missing

- The project was written on another system: `D:\` on a Mac, `/Volumes` on Windows, a share mounted as a folder.
- The drive has another letter or name today. The same folders are tried on every mounted drive, except for a file at a drive's root, where only the name would match.
- The whole folder moved. Premiere's relative path is tried from the project's folder. A record can hold several.
- The name is spelled the same but encoded or capitalized differently (é as one or two characters).
- We may not look (`denied`), or gave up looking in a huge folder (`searchCut`). Both are said.

### A file is found and it's the wrong one

- Every camera card has a `C0001.MP4`. A match by name alone is `ambiguous` unless the file is right beside the project or its folder's name matches too.
- Several copies fit: `ambiguous`, with all of them listed.
- Two clips end up on one file: both become `ambiguous`.
- The relative path names a different file than the full path: `ambiguous`.

### The list is complete and the send isn't

- **Image sequences.** The project names the first frame. The frame count comes from its length, so missing frames are counted.
- **RED.** The project names one `.R3D`. Everything in its `.RDC` folder goes with it.
- **Sidecars.** `.xmp`, `.sidecar`, `.RMD` and camera XML with the clip's name go with it.
- **Spanned clips on cards** (P2, AVCHD, XDCAM, Canon XF). Which files continue a clip is only written in the card's own index. We don't guess: the file carries the card's folder, so the window can offer all of it.
- **Linked After Effects projects and other projects.** They use files of their own that we don't read. They are marked `opaque`.
- **Online-only files** (iCloud, OneDrive, Dropbox). The size is there and the bytes aren't. Marked `onlineOnly`.

### Something isn't a file, and nobody is told

- **Fonts** in graphics, captions and old titles, by the name the project stores. A text we can't read a font from is counted.
- **LUTs.** Lumetri stores a path and usually a copy (`embedded`). A LUT that came with Premiere has only a name.
- **Plugins.** Video effects that aren't Adobe's, by name. Audio effects often store only an id; those are listed by id.
- **Generated media** (bars, mattes, titles) needs nothing and is listed as such.
- **A field we don't know.** Any other text that looks like a full path is returned as `unrecognised` instead of being dropped.

### Something travels that shouldn't

- Peak files, conformed audio and presets are named in known fields, which are skipped.
- Proxies are marked `proxy`, so the sender can choose.
- A clip whose file is inside a preview folder is footage: somebody imported it.

## Resolve is left out

- A `.drp` lists media in two places. Clips on a timeline have a plain `MediaFilePath`. The media pool has only an undocumented binary field. In a real export from Resolve 21.0.2, `neutral-audio.flac` is in the pool and in no `MediaFilePath`, so reading the plain paths loses it without a sign.
- Grades, where a LUT would be named, are compressed blobs with no published layout.
- The only licensed samples we found are 21.0 and 21.1 exports of a few plain clips: no camera formats, image sequences, proxies or LUTs.
- FCPXML and XML exports describe one timeline, so media outside it is lost. We found no licensed export made by Resolve to test, so this isn't a better way in yet.
- Resolve can gather a project and its media itself with **Export Project Archive** (`.dra`). Sending that folder needs nothing from this code.
