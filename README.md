# Watch Together ♡

Watch a movie together from far away. Each person plays their own copy of the
movie file, or the same YouTube video. Play, pause and jumps stay in sync, and
you can chat and send little reactions while you watch.

- **Light on data:** the movie is never uploaded or streamed by this app. The
  room only sends tiny messages: play, pause, time, chat and reactions.
- **Works on weak phones:** a plain web page with no framework, about 9 KB of
  JavaScript after gzip.
- **Voice chat:** talk while you watch. The movie turns down while the other
  person speaks (except on iPhone, where pages can't change the volume).
  Voice goes straight from phone to phone at about 32 kbps, roughly 15 MB an
  hour.
- **Two volumes:** 🔊 in the controls opens two sliders, **🎬 Movie** and
  **🎙 Voices**, so you can hear each other over a loud scene or turn the
  movie up. They are remembered on this device. While the other person
  talks, the movie dips to 35% of its level. On iPhone, Safari won't let a
  page change a video's volume, so the sound goes through Web Audio once you
  move a slider. The side buttons still change both together there.
- **Faces (optional):** on a call, tap **📷 Camera** to show a small round
  video of your face. It sits under the movie, or over it in big-screen mode,
  and you can tap a face to make it bigger. It is light on purpose: 320×240
  at 15 fps, up to 150 kbps (about 65 MB an hour each way). If the connection
  gets weak, the camera first drops to 8 fps and 70 kbps, then pauses, so the
  movie and voice stay smooth.
- **Every device:** it runs in any modern phone or computer browser, with no
  install.
- **Free to run:** one Cloudflare Worker serves the page as static files, plus
  one Durable Object per room.

## How watching works

- **Starting:** both people tap ▶ / **I'm ready**. When everyone is ready, a
  3-2-1 starts the movie on every phone at the same moment.
- **Pause:** anyone can pause, and it pauses for everyone at once.
- **Play again:** anyone can press ▶. Everyone gets a short 2-1, then it
  continues together.
- **Jumping:** the time bar and the ±10 s buttons move everyone.
- **Hold for 2×:** press and hold the movie (like TikTok) to watch at 2×,
  for both of you, and let go to go back to the speed from before. A short
  tap still shows the controls, and moving your finger cancels it.
- **Lite mode:** fewer effects (no shadows, fades or floating animations)
  and fewer background checks, for older phones. It turns on by itself on
  phones with little memory or few cores. Switch it in the 🔊 panel.
- **Speed:** the **1×** button sets the speed for both of you (0.75× to 2×).
  It has to be shared: two phones at different speeds would drift apart at
  once. The other person sees "Min set the speed to 1.5×".
- **Alone is fine too:** with nobody else in the room, ▶ just plays. When
  your person joins, they land on the same moment. If someone leaves or
  loses the connection, the movie pauses (so they don't miss anything), and
  the other person can tap **▶ Keep watching**.
- **The end:** "The end ♡" offers *Watch again* (back to Ready) or *Pick
  another movie*. If you come back to a room later, you can continue the
  last movie where you stopped, or pick something new.
- **iPhone and Safari:** a browser may refuse to start a video with sound
  unless the person tapped. Then the movie starts **muted, still in sync**,
  with a "🔇 Tap for sound" button. One tap anywhere turns the sound on.
- **Full screen:** on Android and computers, ⛶ goes truly full screen. On
  iPhone, Safari can't make a web page full screen (only its own video
  player). ⛶ fills the page and explains the two ways to lose Safari's bars:
  add Watch Together to the Home Screen (it then opens as its own app,
  without bars), or use the phone's own player for a movie file.
- **iPhone Safari:** Safari stutters whenever a video's speed changes, so on
  iPhone the app never changes speed. It lines up behind each countdown, and
  if a gap over 0.4 s lasts 3 s, it fixes it with one small jump (at most
  every 10 s). Videos bigger than 1080p (iPhone 4K/HDR clips) get a hint to
  use a 1080p copy, because iPhone Safari often stutters on them.
- **`?plain`:** plays the file on this phone with its own controls and no
  syncing. Use it to check whether a stutter comes from the file or the app.
- **Debugging on a real phone:** add `?debug` to a room link (for example
  `/r/abc…?debug`) to see the room's state, this phone's drift and the last
  player events under the video. A screenshot of it helps with bug reports.
- The app draws its own controls in place of the video's built-in ones, so
  every action goes through the room. It also asks Safari for permission to
  play when you tap, so a start from the other phone isn't blocked later.

**Private rooms for two:** a room link that starts with `duo_` (Our Little
Universe makes these) holds two people at most and has no Invite button. A
third person sees that the room is full. The same person on two devices
counts as two. Rooms made with *Create a room* hold up to 8 people.

## How it works

```text
Phone A ──┐                                  ┌── Phone B
 movie.mp4 │  play/pause/seek, chat, ❤️      │  movie.mp4
 (local)   └──► Worker ─► Room (Durable Object) ◄──┘  (local)
               /ws/<room>   one per room link
```

- `src/shared/protocol.ts`: message types and validation, the sync maths and
  the YouTube link parsing. The browser and the Worker share this file.
- `worker/index.ts`: the Worker, which accepts only same-origin sockets, and
  the `Room` Durable Object. The room keeps the playback state and the last 40
  chat lines. It uses WebSocket hibernation, so a quiet room costs nothing.
  Rooms delete themselves 30 days after their last visit.
- `src/web/`: the page (`main.ts`), the auto-reconnecting socket
  (`connection.ts`), the file and YouTube players (`players.ts`), the
  voice and camera call (`voice.ts`, `camera-quality.ts`) and the two
  volumes (`audio-mixer.ts`).

**Voice and camera:** each pair of people in voice gets one direct WebRTC
connection, which carries the camera too. Only one side (the one with the
larger id) starts each connection, so two phones never start at the same
moment and get stuck. A connection that isn't through in 8 seconds starts
over on both sides. Turning the camera on the first time adds a video line
to the connection. After that, on and off only swap the track. The room only passes the short setup messages between them, and
the audio never goes through it. Some mobile networks block direct
connections. For those, add a TURN relay (see below). Without one, voice
still works on most Wi-Fi and many mobile networks.

**Sync:** the room stores *"position P was right at server time T, playing
or paused"*. Each phone learns its clock difference from the server through
pings, and works out where the movie should be right now. Drift under 1
second is fixed by playing up to 10% faster or slower, which is hard to
notice. Bigger drift jumps. When everyone taps Ready, the room schedules a
start 3.5 seconds ahead, so every phone starts at the same moment.

**Access:** anyone with a room link can join it, and a link contains 128
random bits, so it can't be guessed. A room holds up to 8 people. Each socket
is rate-limited.

## Develop

This project uses [pnpm](https://pnpm.io) (`corepack enable` sets it up).

```sh
pnpm install
pnpm dev           # builds the page, then serves page + Worker on http://localhost:8787
pnpm dev:web       # in a second terminal: rebuilds the page when files change
pnpm test
pnpm typecheck
```

To test on your phone over Wi-Fi, open `http://<your-computer's-LAN-IP>:8787`.
For two people on one computer, use two different browsers, or a normal
window plus a private one. Each browser remembers its own name.

## Deploy (free)

```sh
pnpm wrangler login
pnpm run deploy
```

Wrangler prints the address, such as
`https://watch-together.<you>.workers.dev`. You can add your own domain,
such as `watch.htetkooo.dev`, in the Cloudflare dashboard under
**Workers & Pages → watch-together → Settings → Domains & Routes**.

## Voice relay (TURN), optional but recommended

Many mobile networks, especially behind carrier-grade NAT, block direct
phone-to-phone connections. Cloudflare Realtime TURN relays the voice in
those cases.

1. In the Cloudflare dashboard, open **Realtime → TURN Server** and create a
   TURN key. You get a *Turn Token ID* and an *API Token*.
2. Save both as Worker secrets, then deploy again:

   ```sh
   pnpm wrangler secret put TURN_KEY_ID
   pnpm wrangler secret put TURN_KEY_API_TOKEN
   pnpm run deploy
   ```

The Worker hands out TURN credentials only to people who joined a room, and
each person can ask only a few times an hour. The credentials last 4 hours.
Without these secrets, the app uses free STUN only.

For local testing, put the same two values in a git-ignored `.dev.vars`
file.

## Free plan limits

On the Workers Free plan, Durable Objects allow 100,000 requests and 13,000
GB-s of active time a day. Incoming socket messages count as 1/20 of a
request, and quiet rooms hibernate. A movie night for two uses roughly a few
hundred requests. If a limit is ever reached, Cloudflare refuses the extra
requests until the next day (00:00 UTC). It does not send a bill.

TURN: Cloudflare includes 1,000 GB of relay traffic a month before it
charges anything. Voice at 32 kbps uses about 15 MB an hour, and only calls
that can't connect directly use the relay.

## Known limits

- iPhone can't play MKV files, and some Android phones can't play HEVC/H.265
  files. MP4 (H.264) plays everywhere. The page shows a clear message when a
  file won't play.
- Both people need the same file. If the lengths differ by more than 3
  seconds, the page warns about it.
- On iPhone, leaving the app or locking the screen closes the connection.
  The page reconnects and catches up by itself when you come back, and it
  keeps the screen awake while a movie plays.
- Without earphones, your microphone picks up the movie from your speaker,
  and the other person hears it twice. Echo cancellation helps, but
  earphones work best. The page reminds you once.
- On iPhone, an active microphone can make the movie play a little quieter.
  That is how iOS handles calls.
- On YouTube, ads can show at different times for each person. Sync returns
  when the ad ends. Some videos can't be embedded.

## Next steps

A "movies we watched" list.
