# Hideout

Private, real-world hide and seek for you and your friends. It's one static web page hosted on GitHub Pages, with Firebase Realtime Database for live sync.

- **No accounts.** Firebase Anonymous Auth gives each phone a random ID. There are no emails, names on file, or birthdays.
- **End-to-end encrypted.** Player names, locations, the zone and chat are encrypted in the browser with AES-GCM. The key lives only in the invite link's `#fragment`, which browsers never send to any server. Firebase stores ciphertext.
- **Location only during a round.** Hunters never see runners live, only ping snapshots. Runners see only their own team.
- **Data deleted.** The host's phone deletes the room when they close it. Rooms they abandon are deleted the next time they open the app (after 12 hours).

## How a round works

1. The host taps **Host a game**, places the zone on the map and sets the rules, then shares the invite link or QR code.
2. Players pick Hunter, Runner or Random. The app balances teams: at least 1 hunter per 10 players, and never more hunters than runners.
3. **Head start:** runners hide inside the zone while hunters stay put.
4. **Hunt:** every N minutes, each runner's phone sends a ping. Hunters see where every runner was at that moment.
5. A runner who is outside the zone for 30 s becomes visible to everyone. After 2 min outside, they're tagged automatically.
6. A tag happens in person. The runner taps **I got tagged** to confirm.
   - **Classic:** tagged runners are out and can watch everyone.
   - **Infection:** tagged runners become hunters.
7. Runners win if anyone is still free when time runs out. Hunters win by catching everyone.

Optional extras:
- **Shrinking zone:** the next circle is shown dashed, with a 1-minute warning before it shrinks.
- **Team chat**, and an **emergency** button that shows your location to everyone.

### Location while phones are locked (a host setting)

A website can't read GPS from a locked phone, so the host picks one of two modes:

| Mode | How it works | Trade-off |
|---|---|---|
| **Keep screen awake** | The page keeps the screen on with the Wake Lock API. Pocket mode (☾) blacks out the screen. Pings and zone checks are fully automatic. | Battery. Bring power banks. |
| **Check in at pings** | Lock your phone freely. At each ping time, runners open the app and it sends their location straight away. The HUD shows the clock time of the next ping, so runners can set a timer. | Honor system. Check-ins later than the grace window show up as **late** to hunters. Missed pings are flagged. |

## Setup (about 10 minutes)

### 1. Firebase project (free Spark plan, no credit card)

1. Go to <https://console.firebase.google.com>, click **Create a project**, and name it anything. Turn off **Google Analytics**, which isn't needed.
2. **Build → Authentication → Get started → Sign-in method → Anonymous → Enable → Save.**
3. **Build → Realtime Database → Create Database.** Pick the location nearest you and choose **Start in locked mode**.
4. Open the database's **Rules** tab, replace everything with the contents of [`database.rules.json`](database.rules.json), and click **Publish**.
5. **Project settings** (gear icon) → **General** → **Your apps** → click the **`</>`** (Web) icon. Register an app with any nickname. You don't need Firebase Hosting.
6. Copy the `firebaseConfig` object it shows into [`js/config.js`](js/config.js). Make sure it includes a `databaseURL` line. If it doesn't (because the app was registered before the database existed), copy the URL from the top of the Realtime Database page.

Recommended:
- **Authentication → Settings → Authorized domains:** add `<your-github-username>.github.io`.
- In [Google Cloud Console → APIs & Services → Credentials](https://console.cloud.google.com/apis/credentials), open the "Browser key" Firebase created and restrict it to **HTTP referrers** `https://<your-github-username>.github.io/*`. That way other sites can't use your quota.

The Firebase web config is **not a secret**. Every Firebase site ships it to the browser. Your data is protected by the database rules, plus end-to-end encryption.

### 2. GitHub Pages

Commit `js/config.js` and push. Pages serves the `main` branch root. Your game will be at `https://<user>.github.io/<repo>/`.

### 3. Play

Open the URL on your phone, then tap Share → **Add to Home Screen** so it runs like an app.

## Testing on one computer

Add `?dev` to the URL, e.g. `https://<user>.github.io/<repo>/?dev`. Dev mode:
- Gives each **tab** its own identity, so you can open three tabs and play against yourself.
- Lets you **tap the map to move** instead of using GPS.
- Allows starting with 1 player.

Anyone can add `?dev`. It's a game among friends, so this relies on trust.

Logic tests (team balancing, zone shrinking, crypto) need Node 22+:

```sh
npm test
```

## Files

| File | What |
|---|---|
| `index.html`, `style.css` | All screens: home, lobby, game HUD, results |
| `js/app.js` | Firebase sync, lobby, game engine (phases, pings, zone checks, tags, win check), map, chat |
| `js/geo.js` | Distance, seeded zone-shrink schedule (every phone computes the same circles) |
| `js/roles.js` | Team balancing |
| `js/crypto.js` | AES-GCM seal/unseal, room IDs and keys |
| `database.rules.json` | Realtime Database security rules: members only, team-only live locations and chat |

## Limits and honest caveats

- **No server referee.** Every phone runs the same rules from the same synced clock. A friend who knows how could cheat with browser dev tools. Play with people you trust.
- **iPhone:** web pages can't vibrate on iOS, so you get sounds and banners instead. Keep the ringer on.
- **Free tier:** 100 simultaneous connections and 10 GB/month download. That's far more than a friend group uses.
- Map tiles come from OpenStreetMap, which is fine for light private use.
