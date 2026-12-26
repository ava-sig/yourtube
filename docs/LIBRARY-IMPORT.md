# Importing staged media

Wait for all transfers to finish. Stage sources in separate directories on the
same mounted volume. The importer hashes files and creates hard links in the
destination, preserving relative paths and leaving staging in place. Hard links
share bytes with staging, so do not edit staged files in place.

Run a preview first.

```sh
npm run library:import -- --volume-root /mnt/volume \
  --destination /mnt/volume/yourtube/media \
  --source /mnt/volume/staging/laptop --source /mnt/volume/staging/usb
```

Add `--apply` to create the links. Redirect standard output to a JSONL report
outside the destination. Identical files are reused, and differing files at the
same relative path are reported as conflicts and left untouched. Exit code 2
indicates conflicts or errors. Repeating the command checks existing files.
The importer does not migrate database records or remove staging.

For a fixed Linux volume, set `YOURTUBE_EXTERNAL_MEDIA_VOLUME_ROOT` to the
mount point and `YOURTUBE_MEDIA_DIR` to the media directory beneath it.
The mount check requires the volume and its parent to have different device IDs.
