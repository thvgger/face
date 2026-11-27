# Face ID Prototype

Webcam face recognition in the browser, built on [@vladmandic/human](https://github.com/vladmandic/human).
Everything runs locally: models load from `node_modules`, and enrolled faces are stored in the browser's
`localStorage`. Nothing is uploaded.

## Run

```bash
npm install
npm start
```

Open http://localhost:8080 and allow camera access. The camera only works on `localhost` or HTTPS.

## Demo flow

The home screen has two choices:

- **Register** (first time): type a name, press Enter, centre your face in the circle, and look at the camera for
  a second or two while the ring fills. Five straight-on samples are kept. If the face already matches someone registered under another name,
  it offers to sign in instead. If it matches someone with the same name, the samples are added to that person.
- **Batch registration**: with **Keep registering** ticked on the register screen (the default), a finished
  registration returns to an empty name field after 2 seconds (Enter skips the wait), so an operator can go
  name, Enter, face, name, Enter, face… The screen lists who was registered this session.
- **Scan my face** (coming back): look straight at the camera while the ring fills. It averages about 10 frames,
  then runs the liveness check below, and shows **Welcome back, _name_!** with when you were last seen, your
  visit count and the match score, or **We don't recognise you** with a button to register. Result screens
  return home after 15 seconds, so it can run unattended as a kiosk.

The scan circle shows a fixed view of the middle of the camera image, and people move themselves into it (they
get "Move your face into the circle" until they do). Admin → Settings can switch back to a circle that zooms
onto the face.

## Liveness check

Signing in has to pass up to three checks before the name is shown. Each one can be turned on or off in
Admin → Sign-in checks. With all three, a sign-in takes about 8–10 seconds.

1. **Anti-spoof**: Human's anti-spoof (`real`) and liveness (`live`) scores, averaged over the identify frames,
   must both be at least `LIVENESS_MIN` (0.5). A failure shows the scores, so you can tune it.
2. **Screen flash**: the screen turns red, green and blue in a random order (5 colours, half a second
   each) while the person holds still. A face near the screen picks up a little of each colour. The app
   samples the cheeks and nose, takes out overall brightness, and checks that the colour shifts follow the
   sequence (`FLASH_MIN_CORR`) and are big enough (`FLASH_MIN_SHIFT`). A video replayed on a phone, or a feed
   injected through a virtual camera, doesn't respond. It changes twice a second, under the WCAG limit of three
   flashes a second, but warn people with photosensitive epilepsy. In a very bright room the reflection may be
   too faint; the failure message shows the response so you can tune it, or turn the flash off.
3. **Random moves**: three moves from *turn left*, *turn right* and *open your mouth*, in a random order, with
   5 seconds each. Admin can limit it to turns or to the mouth (with only the mouth, it's asked once). Each
   move must start from facing the camera with the mouth closed, and a move that wasn't asked for fails the
   check, so a video that cycles through every move can't pass by doing them all. After the last move the
   person looks back at the camera, and the face must still match. (Blinks were tried and dropped: the face
   mesh doesn't track eyelids reliably enough.)

At every point, the same single face must stay in view. If it leaves for more than a moment or a second face
appears, sign-in starts over with a new challenge.

**Where the challenge comes from**: `server.js` picks the moves and colours for each sign-in
(`GET /api/challenge?moves=left,right,mouth`, using `crypto.randomInt`), so the order can't be predicted in advance. The browser still
checks whether the person did them, so someone with DevTools on the kiosk could get around it. To make it
tamper-proof, the browser has to send its frames to the server and the server has to do the checking.

Blocked attempts and the reason are logged in Admin → Activity.

**Tested** in headless Chrome with a photo as the camera:
- The photo was rejected by anti-spoof (40%). Human's `live` model gave it 97%, so don't rely on that model alone.
- With anti-spoof off, the photo failed the flash (no colour response) and timed out on the moves.
- A simulated face that reflects the screen passed the flash, even at a faint 2 levels of brightness.
  One that reflected the wrong colours failed.

Not yet tested with a real person: how strongly real faces reflect under your lighting, and how the moves feel.
Do a few real sign-ins before relying on it.

## Admin

**Admin** (top right) opens the original live view:

- **Live view**: faces in view are boxed and labelled with the best match and its similarity. **Here now**
  lists who is currently in view, and **Activity** logs arrivals, departures, registrations and sign-ins.
- **People**: everyone registered, with sample and visit counts. Remove one person, or **Remove all** to reset
  the demo.
- **Add from photo**: adds samples from image files to the person with that name, or creates them.
- **Sign-in checks**: turn anti-spoof, the screen flash and the random moves on or off, and choose which moves
  (head turns, open mouth). The card says which checks are running, and warns when they're all off.
- **Settings**: switch the scan circle to **zoom onto the face**, and switch registration to the **full circle
  scan** (two passes rolling your head around a ring). That's slower, but it adds samples from every
  direction, which helps the live view recognise turned heads. Sign-in only accepts straight-on faces, so
  quick mode is enough for it.
- **Threshold**: Human scores similarity from 0 to 1, and about 0.5 or higher counts as a match. Raise the
  threshold if strangers get matched; lower it if registered people show as Unknown.
- **Export / Import**: save the registered people as JSON, or load them into another browser.

Registrations are stored in this browser's `localStorage`, so people are recognised when they come back to the
same browser on the same machine. Clearing site data removes them.

## Files

- `index.html`: screens (home, register, admin, scan overlay) and styles
- `app.js`: detection loop, matching, register and sign-in scans, storage
- `server.js`: a small static server (`npm start`) and the liveness challenge endpoint

## Limits

This is a prototype. All the checks run in the browser, so anyone with DevTools on the kiosk can bypass them,
and a good enough mask or a deepfake that responds live could too. Don't use it to guard anything important
until matching and liveness move to the server. Accuracy drops with poor lighting, small faces, and photos taken years apart.
