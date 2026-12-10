# Changelog

## 0.5.0 (2026-12-03)

**Server update needed:** this release changes the server too, so update it along with the plugin ([how](https://github.com/alexjsp/tezca-obsidian-sync#updating)).

### Plugin

- Guests can pair devices and use their recovery key.
- Wait quietly for a missing key instead of refetching a note over and over.
- Trust no key on a new device until its index has synced.
- Never fall back to an older key after a newer one is trusted.
- Keep loading what removed or demoted members wrote.
- Make sure a shared folder's new key always gets committed.
- Pass trusted keys to new devices so an empty index can't stand in for them.
- Typing in a note with Windows line breaks lands where it was typed.
- A note renamed and then deleted elsewhere stays deleted.
- A note renamed onto a deleted note's name keeps its own text.
- Renaming a note someone has open no longer leaves an "(edited on …)" copy.
- First sync of a large vault no longer slows to a crawl.
- An attachment version that lost a race to another device survives a delete.

### Server

- Bound each WebSocket's outbound queue in bytes.
- Share invites stop working when their creator stops owning the share.
- Remember only registered users' request signatures, and boundedly.
- Share invites only for shares, never from guests, and a rotation limit.

## 0.4.5 (2026-12-02)

### Plugin

- Reopen the local database when the browser closes it.

## 0.4.4 (2026-11-24)

### Plugin

- Removing a duplicate entry never deletes the file its twin owns.
- Display name and colour sync across your own devices.

## 0.4.3 (2026-11-24)

### Plugin

- Keep BRAT's beta plugin list on each device.

## 0.4.2 (2026-11-24)

### Plugin

- Tap the settings-changed notice to reload Obsidian.

## 0.4.1 (2026-11-24)

**Server update needed:** this release changes the server too, so update it along with the plugin ([how](https://github.com/alexjsp/tezca-obsidian-sync#updating)).

### Plugin

- Admins can make other people admins.

## 0.4.0 (2026-11-24)

**Server update needed:** this release changes the server too, so update it along with the plugin ([how](https://github.com/alexjsp/tezca-obsidian-sync#updating)).

### Plugin

- Only mount shared folders in ordinary vault folders.
- Confirm every setup link, naming its host, before contacting it.
- Validate presence data from other members; show real plugin names.
- Clients only encrypt with space keys they can verify.
- Pin each host's server identity before signing in.
- Recovery key instead of a 24-word phrase.
- Standalone recovery script: your vaults from the server's data and your recovery key.
- Retry a signed request the host saw as a repeat.
- Admins can see and remove people on their host.

### Server

- Count note edits toward the guest quota, cap open pairings.
- Tighter WebSocket limits before authentication.
- Read deadlines for request bodies.
- Admin endpoints to list and remove host users.
- Accept each signed state-changing request only once.
- Limit failed secret checks per address, warn about risky config.

## 0.3.3 (2026-11-24)

**Server update needed:** this release changes the server too, so update it along with the plugin ([how](https://github.com/alexjsp/tezca-obsidian-sync#updating)).

### Plugin

- Fix other people's cursors breaking after a triple-click selection.
- Welcome screen to choose your name, colour and picture; bigger avatars.
- Settings repair: prefer the real copy over an empty placeholder.
- A tidier settings page.

### Server

- PUID/PGID support for running as a chosen user.

## 0.3.2 (2026-11-24)

**Server update needed:** this release changes the server too, so update it along with the plugin ([how](https://github.com/alexjsp/tezca-obsidian-sync#updating)).

### Plugin

- Make copying the recovery phrase work, and easier to find; quieter status bar.
- Profile pictures on live cursors.
- Send share invites as https invite-page links; accept both link forms.
- Never rename settings files apart; keep local safety copies.
- Keep the edit log for 30 days and restore notes to any point in it.
- Draw avatar initials with CSS; e2e for point-in-time history.
- Recommended plugins for shared folders.

### Server

- Serve an invite page and send host invites as https links.
- Home page: no rule above the first Using Tezca item.

## 0.3.1 (2026-11-24)

### Plugin

- Don't break sync when several settings-sync switches are flipped quickly.

## 0.3.0 (2026-11-24)

**Server update needed:** this release changes the server too, so update it along with the plugin ([how](https://github.com/alexjsp/tezca-obsidian-sync#updating)).

### Plugin

- Engine: mount shares from the root space's mount table.
- Shared folders UI and tests against the real server.
- Settings: list shared folders; republish profile on name/colour change.
- Wait for a share's key before mounting; never push without a key.
- Never decide disk vs CRDT before the CRDT has synced; keep startup edits.
- Shares across hosts and hostless guests.
- Never remove a share's mount folder as a dead root folder.
- Live Canvas: merge concurrent canvas edits per card and per field.
- Sync .obsidian settings by opt-in category.
- Don't let a verify re-create a file whose local delete/move is queued.
- Keep a rename made during startup a rename, not a delete plus a new file.
- Recognise files moved while sync wasn't running; don't misread queued moves as deletes.
- Treat a file that vanished before it could be read as missing.
- Remove the old folder left behind when a folder is renamed elsewhere.
- Let someone rejoin a shared folder they left.
- Keep viewers' open notes in step with the share, and follow role changes.
- Fix settings sync missing changes made while Obsidian is running.
- Show existing cursors straight away to someone who opens a note.
- Add the commands the safety brake points to.
- Show names of members once they can write; explain unnamed viewers.
- Tell a guest when their storage is full.

### Server

- Share invites, membership, key rotation and SpaceChanged.
- Guests, profile spaces, guest blob quota, role in /api/info.

## 0.2.0 (2026-11-23)

**Server update needed:** this release changes the server too, so update it along with the plugin ([how](https://github.com/alexjsp/tezca-obsidian-sync#updating)).

### Plugin

- Sync attachments and other non-Markdown files as encrypted blobs.
- Version snapshots, note/attachment history and restoring deleted files.
- History and recently-deleted modals.
- Let an unsynced local edit follow a remote rename.
- Keep an edit that races a remote rename as its own file.
- Fix a note vanishing from one device when an edit races its deletion.

### Server

- Encrypted blob store (filesystem or S3) and snapshot history.

## 0.1.2 (2026-11-23)

### Plugin

- Never merge editor text into a doc when binding.

## 0.1.1 (2026-11-23)

### Plugin

- Fix editor bind loop that froze Obsidian when opening a note.

## 0.1.0 (2026-11-23)

First release.
