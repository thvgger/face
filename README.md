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

## Use

- **Enroll**: type a name and click **Scan face**. Look at the camera until the ring appears, then roll your
  head slowly until every tick around the circle turns green. Do this twice. Each direction you point adds a
  sample, so the person is recognised from more than one angle. **Enroll from photo** adds samples from image
  files instead. Enrolling a name that already exists adds samples to that person.
- **Recognise**: faces in view are boxed and labelled with the best match and its similarity. **Here now**
  lists who is currently in view, and **Activity** logs arrivals and departures.
- **Threshold**: Human scores similarity from 0 to 1, and about 0.5 or higher counts as a match. Raise the
  threshold if strangers get matched; lower it if enrolled people show as Unknown.
- **Export / Import**: save the enrolled people as JSON, or load them into another browser.

## Files

- `index.html`: layout and styles
- `app.js`: detection loop, matching, enrollment, storage
- `server.js`: a small static server (`npm start`)

## Limits

This is a prototype. The `real` and `live` scores are rough anti-spoofing hints and don't stop someone holding
up a photo or a screen. Accuracy drops with poor lighting, small faces, and photos taken years apart.
