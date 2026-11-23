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

- **Register** (first time): type your name, then look at the camera until the ring appears and roll your head
  slowly until every tick around the circle turns green. Do this twice. Each direction you point adds a sample,
  so you're recognised from more than one angle. If your face already matches someone registered under another
  name, it asks whether to sign in as them instead. If it matches someone with the same name, the new samples
  are added to that person.
- **Scan my face** (coming back): look straight at the camera while the ring fills. It averages about 10 frames
  and shows **Welcome back, _name_!** with when you were last seen, your visit count and the match score, or
  **We don't recognise you** with a button to register. Result screens return home after 15 seconds, so it
  can run unattended as a kiosk.

## Admin

**Admin** (top right) opens the original live view:

- **Live view**: faces in view are boxed and labelled with the best match and its similarity. **Here now**
  lists who is currently in view, and **Activity** logs arrivals, departures, registrations and sign-ins.
- **People**: everyone registered, with sample and visit counts. Remove one person, or **Remove all** to reset
  the demo.
- **Add from photo**: adds samples from image files to the person with that name, or creates them.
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

This is a prototype. The `real` and `live` scores are rough anti-spoofing hints and don't stop someone holding
up a photo or a screen. Accuracy drops with poor lighting, small faces, and photos taken years apart.
