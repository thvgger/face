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

- **Register** (first time): type a name, press Enter, and look at the camera for a second or two while the ring
  fills. Five straight-on samples are kept. If the face already matches someone registered under another name,
  it offers to sign in instead. If it matches someone with the same name, the samples are added to that person.
- **Batch registration**: with **Keep registering** ticked on the register screen (the default), a finished
  registration returns to an empty name field after 2 seconds (Enter skips the wait), so an operator can go
  name, Enter, face, name, Enter, face… The screen lists who was registered this session.
- **Scan my face** (coming back): look straight at the camera while the ring fills. It averages about 10 frames,
  then runs the liveness check below, and shows **Welcome back, _name_!** with when you were last seen, your
  visit count and the match score, or **We don't recognise you** with a button to register. Result screens
  return home after 15 seconds, so it can run unattended as a kiosk.

## Liveness check

Signing in has to pass two checks before the name is shown:

1. **Passive**: Human's anti-spoof (`real`) and liveness (`live`) scores, averaged over the identify frames,
   must both be at least `LIVENESS_MIN` (0.5) in `app.js`. A failure shows the scores, so you can tune it.
2. **Blink**: the screen says **Now blink**, and the eyes must close and reopen within 6 seconds. Eye
   openness comes from the face mesh and is measured against the person's own open-eye baseline. The face that
   blinks must still match, and if the face leaves the frame or a second face appears, sign-in starts over.

Blocked attempts are logged in Admin → Activity. In testing, a still photo was rejected by anti-spoof (40%),
and a photo let past that was rejected for not blinking. Note the `live` model scored the same photo 97%, so the
blink is the check that matters most. A video of the person blinking on a phone screen is the remaining weak
spot; anti-spoof is meant to catch screens but isn't reliable. Turn the check off in Admin → Settings if it
gets in the way of a demo.

## Admin

**Admin** (top right) opens the original live view:

- **Live view**: faces in view are boxed and labelled with the best match and its similarity. **Here now**
  lists who is currently in view, and **Activity** logs arrivals, departures, registrations and sign-ins.
- **People**: everyone registered, with sample and visit counts. Remove one person, or **Remove all** to reset
  the demo.
- **Add from photo**: adds samples from image files to the person with that name, or creates them.
- **Settings**: turn the sign-in liveness check on or off, and switch registration to the **full circle scan**
  (two passes rolling your head around a ring). That's slower, but it adds samples from every direction, which
  helps the live view recognise turned heads. Sign-in only accepts straight-on faces, so quick mode is enough
  for it.
- **Threshold**: Human scores similarity from 0 to 1, and about 0.5 or higher counts as a match. Raise the
  threshold if strangers get matched; lower it if registered people show as Unknown.
- **Export / Import**: save the registered people as JSON, or load them into another browser.

Registrations are stored in this browser's `localStorage`, so people are recognised when they come back to the
same browser on the same machine. Clearing site data removes them.

## Files

- `index.html`: screens (home, register, admin, scan overlay) and styles
- `app.js`: detection loop, matching, register and sign-in scans, storage
- `server.js`: a small static server (`npm start`)

## Limits

This is a prototype. The liveness check stops printed photos, but a determined attacker with a video on a screen
or a mask may get through, so don't use it to guard anything important. Accuracy drops with poor lighting, small faces, and photos taken years apart.
