# Nooliyodu Simulator - online version (Render)

A 3D open-world RP game. Players log in with just a name, walk around the same city
and see each other with name tags above their heads. Day, night and rain are shared by everybody.

No npm packages are needed: `server.js` serves the game and runs the WebSocket relay by itself.

## Put it on Render (Malayalam short version at the bottom)

1. Create a new GitHub repository and upload everything in this folder (`server.js`, `package.json`,
   `render.yaml`, `public/index.html`).
2. On https://render.com choose **New + > Web Service** and connect that repository.
   (Or choose **New + > Blueprint**, which reads `render.yaml` automatically.)
3. Settings if you fill them by hand:
   - Runtime: **Node**
   - Build command: `npm install`
   - Start command: `npm start`
   - Health check path: `/healthz`
   - Instance type: Free to start with
4. Wait for the deploy to finish, then open the `https://....onrender.com` address. Share that link.

Test on your own computer first: `node server.js`, then open http://localhost:3000

## Settings (environment variables, all optional)

| Name | Default | Meaning |
| --- | --- | --- |
| `MAX_PLAYERS` | 60 | Players allowed at the same time. Extra players see "Server full" |
| `VIEW_RANGE` | 1600 | Other players farther than this (map units) are not sent to you |
| `ALLOWED_ORIGINS` | any | Comma separated list of sites allowed to connect, e.g. `https://yourgame.onrender.com` |

## What is shared between players and what is not

Shared: player positions, names, cars/bikes/buses a player is driving, time of day, rain.
One player sleeping at night moves the clock to morning for everybody (once per 30 seconds at most).

Online TDM: when 2 or more real players are inside the TDM arena they are split into Blue and Red, shoot each other (bots disappear), first team to 15 kills wins and gets Rs 1000. If you are alone in the arena you play against bots as before. The server checks every hit (same arena, different team, damage and range limits, 1.5 s spawn protection).

Arena rules: 200 HP. AK-47 hit = 20 HP, Pistol 15, Shotgun 60. Vim (Medicine Shop, Rs 50) gives +50 HP after a 2.5 s loading bar. Outside the arena there is no player-vs-player damage (safe zone); NPC pedestrians (200 HP) can be shot anywhere but the police come. Chat (top of the screen) is shared by everybody online, names are shown with every message.

Not shared (each player has their own copy): traffic, pedestrians, police, bank robbery cash,
jobs, shop purchases and the TDM arena bots. Nothing is saved after you close the page.

## Good to know

- The free Render plan puts the service to sleep after about 15 minutes with no visits. The next visit
  takes up to a minute to wake it. A paid instance stays awake. Check Render's current pricing.
- The server only relays small messages (about 10 per second per player, only players nearby, only what
  changed), so it needs very little CPU. Raise `MAX_PLAYERS` only after you have tried it with real players.
- Login asks only for a name. Nothing else is collected.
- Names are cleaned (letters, numbers, spaces, `. _ -`, 16 characters) but there is no swear-word filter.
- The 3D engine (three.js) is loaded from cdnjs, so players need internet access to that site.
- The game lowers its own sharpness if the phone is slow (it checks the frame rate while you play).

## Malayalam short version

1. GitHub-il oru repo undaakki ee folder-ile ellaa file-um idu.
2. Render-il New > Web Service, repo select cheyyu. Build: `npm install`, Start: `npm start`.
3. Deploy kazhinjaal kittunna `onrender.com` link ellaavarkkum ayakkuka. Login-il name mathram kodukkanam.
4. Free plan 15 minute aarum keriyillenkil urangum. Aadyathe open cheyyaan oru minute vare edukkum.
