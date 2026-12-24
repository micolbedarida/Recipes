# Recipes

A personal recipe app. It runs in the browser, works offline, and keeps your data in a
folder called **Recipes** in your Google Drive. There is no server and no build step.

The first owner's folder is called **Micchi's Recipes**, from before the name was changed. The app
looks for `Recipes` first, then for `Micchi's Recipes`.

Needs iOS 16.4 or later, or a current laptop browser.

## Setup, in order

1. Put the app on GitHub Pages (to get its address).
2. Create a Google client ID for that address.
3. Put the client ID in `config.js`.
4. On the laptop: sign in and import your recipes.
5. On the iPhone: add to the Home Screen and sign in.

## 1. Deploy to GitHub Pages

On a free account the repository must be **public**, so it must contain only the app.

**Upload only these:**

```
index.html  app.js  sync.js  db.js  logic.js  styles.css  sw.js
manifest.webmanifest  config.example.js  config.js (from step 3)
icons/  fonts/  privacy.html  README.md  tests.html  tests.js
```

**Never upload** `original-import/`, `Recipes_Export.enex`, `convert/` or `SPEC.md`. They hold your
recipes. `.gitignore` excludes them if you use `git`, but **not** if you drag files into the
GitHub website, so pick the files yourself there.

1. On github.com create a new public repository, for example `recipes`.
2. Choose **Add file → Upload files**, add the files above (drag the `icons` and `fonts` folders too) and commit.
3. Open **Settings → Pages**. Under *Build and deployment* choose **Deploy from a branch**,
   branch `main`, folder `/ (root)`, and save.
4. After a minute the app is at `https://YOUR-USERNAME.github.io/recipes/`.

## 2. Google Cloud setup

1. Go to <https://console.cloud.google.com/> and create a project (for example `Recipes`).
2. **APIs & Services → Library**: find **Google Drive API** and press **Enable**.
3. Open **Google Auth Platform** (the OAuth consent screen):
   - *Branding*: app name `Recipes`, your email as support and developer contact.
   - *Audience*: **External**.
   - *Data access*: add the scope `https://www.googleapis.com/auth/drive.file` only.
   - *Audience*: press **Publish app**. (Or leave it in testing and add yourself as a test user.)
4. **Clients → Create client**, type **Web application**.
   - *Authorised JavaScript origins*: `https://YOUR-USERNAME.github.io`
     (no path and no trailing slash). Add `http://localhost:8000` if you want to run it locally.
   - No redirect URI is needed.
5. Copy the **Client ID**.

The `drive.file` scope lets the app see **only files it created itself**. So:

- Files you put into the folder by hand are invisible to the app.
- Always use the same client ID. A new Google Cloud project could not see the old files.

## 3. config.js

Copy `config.example.js` to `config.js` and paste in your client ID:

```js
window.CONFIG = {
  clientId: '1234567890-abc.apps.googleusercontent.com',
};
```

Upload `config.js` to the repository. A client ID is not a secret; it only works from the
addresses you authorised. The app needs no API key and no client secret.

## 4. First-run import (on the laptop)

1. Open your app's address and press **Sign in with Google**.
2. The app creates the Drive folder, finds it empty and offers the import.
3. Press **Choose folder** and select `original-import/recipes` inside your project folder.
   Your browser may say it will "upload" the files: they are read by the page and sent only
   to your Drive.
4. Keep the tab open until the status at the top says **Synced**.

If it is interrupted, open the app again: the remaining uploads continue.

## 5. iPhone

1. Open the address in **Safari**.
2. **Share → Add to Home Screen**.
3. Open **Recipes** from the Home Screen and sign in there. (The installed app keeps its own
   data, separate from Safari.)
4. Wait for **Synced**. All recipes and photos are then on the phone and work offline.

If the Google sign-in window does not come back to the installed app, close the app fully,
reopen it and try again. This is the part of the app that could only be tested on a real phone.

## Everyday behaviour

- Changes are saved on the device first and sent to Drive when you are online.
- Google sign-ins last about an hour. After that the app keeps working and shows
  **Sign in to sync**. The short-lived access token is stored in the app until it expires.
- **Your Drive copy is the backup.** A browser may clear the data of a web page that is not
  installed.

### Cookbook name

A new person is asked to name their cookbook after signing in for the first time. The name can be
changed any time under **☰ → Settings** (at most 40 characters). It is saved in Drive as
`cookbook.json`, next to `tags.json`, so it follows the person to their other devices.

- Only the title in the app and the browser tab change. The Drive folder keeps its name. **Do not
  rename that folder in Drive**, or a new device will not find the recipes.
- An iPhone may suggest the name when you add the app to the Home Screen. Other devices show
  `Recipes`, which is fixed in `manifest.webmanifest`. Icons already added do not change.

### Theme color

**☰ → Settings** offers orange (standard), blue, purple and green. The choice is saved in Drive as
`settings.json` and follows the person to their other devices. The app icon stays orange. The
colours themselves are at the top of `styles.css`.

### Conflicts

If the same recipe was changed on two devices, the change made **last wins** (by the recipe's
`updated` time). The other version is kept for **7 days** under **Old versions** (linked from **Help**), on the device
that noticed the clash, where you can restore it.

### Edit recipes in the app, not in Drive

Add, change and delete recipes **only in the app**. Do not edit the files in the
`Recipes` (or `Micchi's Recipes`) folder in Drive by hand, and do not drop new recipe files into it.

Why:

- **New files are invisible.** The app uses the `drive.file` permission, so it sees only files
  it created itself. A recipe file you add by hand is never read.
- **Edits are usually ignored or overwritten.** Each recipe file carries an `updated` time, and
  the newer `updated` wins (see Conflicts). A hand edit does not change that time, so the app's
  own copy counts as the same or newer and the next sync can write over your change.
- **A small mistake makes the file unreadable.** Recipes are JSON, and the app skips any file
  that is not a complete, valid recipe. It writes a warning to the browser console and does not
  show the recipe or tell you.
- **Photos are linked by name.** Each recipe lists its photos by file name, so moving, renaming
  or replacing a photo in Drive breaks the link.

Drive is for backup and for restoring from Trash or version history. For any change to a recipe,
use the app: it saves on the device and sends the change to Drive on the next sync.

### Deleting

- Deleting a recipe moves its file and photos to **Drive Trash**, where Google keeps them for
  30 days. To bring it back, restore the `.json` file **and** its photos; it returns at the next sync.
- A device that still has a recipe deleted elsewhere asks whether to **Remove** it or **Keep**
  it (which uploads it again).
- If you delete a recipe on one device while editing it on another, it may come back or end up
  in Trash, depending on which syncs last. Nothing is permanently deleted.
- Removing a photo from a recipe moves that photo to Drive Trash.

### Tags

Renaming, merging or deleting a tag changes every recipe that has it. Changes to more than
20 recipes show a warning first. Drive's version history is the way back.

## Updating the app

After changing any app file, **including `config.js`**, increase `VERSION` at the top of
`sw.js` (`v1` → `v2`) and upload both. Without this, devices keep the old copy. A device
picks up the new version the second time it opens the app.

## Running and testing on your laptop

In the project folder:

```bash
python3 -m http.server 8000
```

Then open <http://localhost:8000/> for the app, or <http://localhost:8000/tests.html> for the
tests (cookbook name, theme, slugify, tag filters, sorting, search, outbox order, tag rename/merge/delete, conflict
rule, Markdown).

## Files

| File | What it does |
| --- | --- |
| `app.js` | Screens and interaction |
| `sync.js` | Local writes, outbox, Google sign-in, Drive sync |
| `db.js` | IndexedDB wrapper |
| `logic.js` | Pure functions, covered by `tests.js` |
| `sw.js` | Keeps the app files for offline use |

The optional `index.json` in Drive is not generated: the app lists the recipe files directly.

## The `original-import` folder is not the current version

`original-import/` (called `build/` until 2026-12-17) holds the recipes as they were when first
converted from `Recipes_Export.enex`. The app imports them into Drive once. After that, **Google
Drive is the current version**: edits, new recipes, tag changes and photos go to Drive and are never
copied back, so the files in `original-import/`, including `recipes/index.json`, go out of date.
The app does not read this folder again. Keep it as the untouched starting point.
