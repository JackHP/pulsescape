// MediaPipe Face Landmarker: finds 478 3D points on the face in each frame,
// running on the phone's GPU. Files come from the PC (web/vendor/), not a CDN.
// Which picture it is given each frame is meshfeed.js's business.

const BASE = "/vendor/mediapipe";

export async function createTracker() {
  let vision;
  try {
    vision = await import(`${BASE}/vision_bundle.mjs`);
  } catch (err) {
    throw new Error(
      "face-tracking files are missing on the PC. Run there: " +
        ".venv\\Scripts\\python.exe -m pulsescape vendor"
    );
  }
  const versions = await fetch(`${BASE}/versions.json`).then((r) => r.json()).catch(() => ({}));
  const { FaceLandmarker, FilesetResolver } = vision;
  const fileset = await FilesetResolver.forVisionTasks(`${BASE}/wasm`);

  const options = (delegate) => ({
    baseOptions: { modelAssetPath: `${BASE}/face_landmarker.task`, delegate },
    runningMode: "VIDEO", // frames arrive in order; lets MediaPipe track between frames
    numFaces: 1,
    outputFaceBlendshapes: false,
    outputFacialTransformationMatrixes: true, // head pose, used in Phase 2
  });

  const mediapipe = versions["tasks-vision"] ?? "?";
  // A second copy of the model that runs on the processor, for comparing (meshfeed.js).
  const makeCpu = () => FaceLandmarker.createFromOptions(fileset, options("CPU"));
  try {
    const landmarker = await FaceLandmarker.createFromOptions(fileset, options("GPU"));
    return { landmarker, delegate: "GPU", mediapipe, makeCpu };
  } catch (err) {
    console.warn("GPU face tracking unavailable, falling back to CPU:", err);
    const landmarker = await FaceLandmarker.createFromOptions(fileset, options("CPU"));
    return { landmarker, delegate: "CPU", mediapipe, makeCpu };
  }
}
