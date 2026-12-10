<p align="center"><img src="assets/banner.svg" alt="Tezca: live, end-to-end encrypted sync for Obsidian, on your own server." width="100%"></p>

Tezca keeps your Obsidian vault in sync across your devices as you type, and lets you share folders that people edit together in real time. It runs on your own server, which only ever sees encrypted data.

- **Live:** changes appear on your other devices as you type, with cursors showing where everyone is.
- **End-to-end encrypted:** your server only ever stores encrypted data. It never sees your notes, file names or cursors.
- **Everything syncs:** notes, images, PDFs and any other files, plus (if you want) Obsidian's settings, themes, hotkeys and plugins.
- **Live Canvas:** cards and connections added or moved on different devices merge, rather than one copy of the board replacing the other.
- **Shared folders:** share any folder with family, friends or colleagues. They can edit with you live, as owners, editors or viewers, even if they don't run a server of their own. You can also join folders shared from other people's Tezca servers.
- **Recommended plugins:** a shared folder can recommend the community plugins its notes need (Dataview, Tasks…), and people who join see the list. If they allow it, Tezca installs them too ([more](#plugins-and-settings-sync)).
- **More than one vault:** connect other Obsidian vaults as separate synced vaults, all with the same identity.
- **History you can trust:** restore any note to any point in the last 30 days, bring back deleted files, and get a local safety copy whenever sync would remove a lot of a file. If a lot of files changed or went missing while Tezca wasn't running, sync pauses and asks before passing that on to your other devices.
- **Yours:** one small Docker container on your own hardware. Nothing else to run.

## Why Tezca?

Tezca is for people who want live, shared editing in Obsidian without anyone else's server being able to read their notes.

| | Tezca | Obsidian Sync | Self-hosted LiveSync | Relay | Syncthing |
|---|---|---|---|---|---|
| Where your notes go | Your server | Obsidian's servers | Your CouchDB or S3 storage, or peer to peer | Relay's servers, or a Relay server of your own | Straight between your devices |
| End-to-end encrypted | Always | By default | Optional | No (encrypted in transit and at rest) | No (encrypted in transit) |
| See others type, with cursors | Yes | No | No | Yes | No |
| Sharing with other people | Folders, as owner, editor or viewer, even across servers | Whole vaults, up to 20 people, each with a subscription | No | Folders, with roles | Folders, device to device |
| Two edits to one note at once | Merged | Merged | Simple ones merged | Merged | A conflict copy |
| Cost | Free, on your own hardware | $4–10 a month per person | Free, plus your storage | Free for small groups, then paid plans | Free |
| Supports the development of Obsidian | No | Yes | No | No | No |

All of them work on iPhone, iPad and Android, though Syncthing has no official iOS app and relies on third-party ones there. Pick **Obsidian Sync** if you'd rather not run a server and don't need to see each other type. Pick **Relay** if live collaboration matters most and end-to-end encryption doesn't. Pick **LiveSync** if you'd like a choice of backends, peer to peer included. Pick **Syncthing** if you only sync your own devices and want no server at all.

Other products' details are as of December 2026, from their own websites and documentation.

## Getting started

You need two things: the **Tezca server** running somewhere your devices can reach, and the **Tezca plugin** in Obsidian on each device.

### 1. Run the server

**On Unraid:** on the **Docker** tab, add `https://github.com/alexjsp/unraid-community-apps` under **Template repositories** and save. Then choose **Add Container**, pick **Tezca** from the template list, and set **Public URL** to the address your devices will use, for example `https://notes.example.com`. (Once Tezca is in Community Applications, you'll be able to install it from the **Apps** tab instead.)

**With Docker anywhere else:**

```sh
docker run -d --name tezca --restart unless-stopped \
  -p 8080:8080 -v tezca-data:/data \
  -e TEZCA_PUBLIC_URL=https://notes.example.com \
  ghcr.io/alexjsp/tezca-server:latest
```

Phones and tablets need **HTTPS**. Put the server behind your reverse proxy (Nginx Proxy Manager, Caddy, Traefik…) with WebSockets allowed, or use Tailscale or a Cloudflare Tunnel. [deploy/README.md](deploy/README.md) has ready-made setups for each.

### 2. Install the plugin

Tezca isn't in Obsidian's plugin directory yet, so it installs through BRAT:

1. In Obsidian, open **Settings → Community plugins**, turn community plugins on, choose **Browse**, and install and enable **BRAT**.
2. In BRAT's settings, choose **Add beta plugin** and enter `alexjsp/tezca-obsidian-sync`.
3. Turn on **Tezca Sync** under **Community plugins**.

This works on iPhone, iPad and Android too. Tezca needs Obsidian 1.15.1 or later.

### 3. Claim your server

While nobody has claimed the server, its container's log shows a **claim link**. On Unraid, click the Tezca icon and choose **Logs**; with Docker, run `docker logs tezca`.

Open the claim link on the device with your vault and press **Open in Obsidian** (or copy it into **Settings → Tezca Sync → Paste link**). That makes you the server's admin and connects your vault. Anyone with the link can claim the server until you do, so claim it before you share its address.

### 4. Save your recovery key

Tezca then shows your **recovery key** (`TZCA-…`): the only way back in if you lose all your devices. Save it in your password manager, or write it down. You can see it again in **Settings → Tezca Sync → Recovery key**.

### 5. Add your other devices

In **Settings → Tezca Sync**, press **Pair device** and scan the QR code with your phone's camera (or open the link on the other device). Pairing copies your identity across, so there's nothing else to type.

### 6. Share a folder

Right-click a folder and choose **Share folder…**, then create an invite link and send it. The other person opens it, follows the instructions on the page, and picks where the folder goes in their vault. To give someone their own private space on your server, use **Create invite** in Tezca's settings.

## Updating

- **Plugin:** BRAT updates its beta plugins when Obsidian starts. To update straight away, run BRAT's "check for updates" command from the command palette.
- **Server:** on Unraid, use **Check for updates** in the Docker tab. With Docker, `docker pull ghcr.io/alexjsp/tezca-server:latest` and recreate the container.

## Your data

- **Backups:** everything the server keeps is in its `/data` folder (`/mnt/user/appdata/tezca` on Unraid). It's all encrypted, so back it up like any other folder. The database (`tezca.db`) is kept in SQLite's WAL mode, so either stop the container first or copy `tezca.db-wal` and `tezca.db-shm` along with `tezca.db`.
- **Recovery key:** without it, a server backup can't be decrypted. Keep it safe, and away from the server.
- **If something goes wrong:** open a note's **Version history** (right-click the file) to restore any point in the last 30 days, or run **Tezca Sync: Show recently deleted files** from the command palette. Before sync overwrites or removes a lot of a file, Tezca also keeps a copy in the hidden `.tezca-backup` folder of your vault for 30 days.

## Plugins and settings sync

Two features can put community plugins on your device. Plugins run code with full access to your vault, so both are off until you turn them on in Tezca's settings:

- **Allow shared folders to install recommended plugins** (under **Shared folders**). Off, people who join a shared folder see the plugins it recommends, each with a link to its page in Obsidian's community plugin list, and install the ones they want themselves. On, Tezca can install and turn them on for you when you choose **Install and enable**, using Obsidian's own installer and only plugins from Obsidian's community plugin list. If community plugins are turned off in that vault (Restricted mode), Tezca asks each time before turning them on.
- **Community plugin code** (under **Settings sync**). Off, settings sync never copies plugins themselves, only (if you turn those on) which plugins are on and their settings. On, the code of plugins you install on one of your devices is copied to your other devices that have it on, and Obsidian runs it there. Turning it on asks first, because it runs code that came from your other devices.

## Limitations

- **Hidden files don't sync.** Files and folders whose names start with a dot are left alone. The one exception is Obsidian's settings folder (`.obsidian`), and only the parts you turn on under **Settings sync**, in your own vault (not in shared folders).
- **Synced settings apply after a reload.** When settings change on another device, Tezca asks you to reload Obsidian to pick them up.
- **Canvas:** edits to different cards merge, but if two people type in the same card at the same moment, one of them can lose what they typed.
- **Other files are whole-file.** Notes and canvases merge edit by edit; images, PDFs and every other file sync as a whole. If two devices change one at once, the last to sync wins and the other version is kept as a conflict copy next to it. Files over the server's size limit (`TEZCA_MAX_BLOB_MB`, 100 MB by default) don't sync.
- **The server sees metadata.** It can't read your notes, file names or folder names, but it does see who syncs and when, how big things are, and who shares with whom.
- **Not in Obsidian's plugin directory yet.** For now it installs through BRAT.

## Network use

The plugin only talks to the Tezca servers you connect to: your own, and any whose invites you accept. The one exception is a shared folder's [recommended plugins](#plugins-and-settings-sync): when Tezca lists them, it reads Obsidian's community plugin list from GitHub (`raw.githubusercontent.com`) for their names and authors, and if you've allowed Tezca to install them and choose to, it reads each plugin's manifest from its GitHub repository and Obsidian's own installer downloads it. Plugin code copied by settings sync goes only through your own server, like the rest of your vault. There's no telemetry or analytics, in the plugin or the server.

## Recovering without Obsidian

If you ever need your notes back without Obsidian or a running server, for example from a backup of the server's data folder, the standalone recovery script rebuilds everything as plain files. You need [Node.js](https://nodejs.org) 22.13 or newer, the server's data folder (`tezca.db` and `blobs/`), and your recovery key.

1. Download `tezca-recover.mjs` from the [latest release](https://github.com/alexjsp/tezca-obsidian-sync/releases/latest).
2. Stop the Tezca container (or copy its data folder somewhere first).
3. Run:

   ```sh
   node tezca-recover.mjs --data /mnt/user/appdata/tezca --out ~/Recovered
   ```

   It asks for your recovery key, then writes each of your synced vaults, with its shared folders, as ordinary Markdown files and attachments you can open in any editor (or as a new Obsidian vault). Add `--include-deleted` to also get back recently deleted files.

Everything is decrypted on your computer; nothing is sent anywhere. Plain shell tools can't do this on their own: the encryption (XChaCha20-Poly1305) and the way notes are stored (as edit histories) need the script. If your server keeps attachments in S3, copy the bucket's `blobs/` folder into the data folder first.

## Learn more

- [How deployment works](deploy/README.md): HTTPS options, reverse proxies, storing attachments in S3.
- [Server configuration](server/README.md): every setting.
- [Development](docs/development.md): building, testing and releasing Tezca.
- [Protocol](docs/protocol.md) and [design notes](docs/plan.md).

## License

[MIT](LICENSE)
