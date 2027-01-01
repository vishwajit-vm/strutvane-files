---
"@strutvane/storage": minor
---

First release, under the new name `@strutvane/storage` (prepared as `@strutvane/files`, which was never published; the GitHub repository is now `vishwajit-vm/strutvane-storage`).

- Install with `npm install @strutvane/storage` (or `node strut add storage`). Subpaths keep their names: `@strutvane/storage/s3`, `/azure`, `/images`, `/clamav`, `/sql`.
- Everything described under "Before the rename" in this changelog is part of this release.
- Accepts `@strutvane/framework` 0.4 to 0.7: the peer range and `strutvane.compat` are `^0.4.0 || ^0.5.0 || ^0.6.0 || ^0.7.0`, so the package installs next to framework 0.6 or 0.7 and their CLIs load it. Built and tested against framework 0.6.3, the version npm serves as `latest`.
- Kept as they were (they describe files, not the package): the `files`, `file_attachments` and quota table names, the `files.*` domain events and the `files.variants` job type, and exported names such as `createFileManager`, `FILES_MESSAGES_EN` and `FilesConfigError`.
