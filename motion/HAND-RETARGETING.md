# Hand retargeting failure and reference requirement

0.3.2 opt-in local experiment: prepare_motion now exposes experimental-inverse as an explicitly inferred correction, with sourceConventionVerified=false. The body axis angles are inverted, left-hand values retained and right-hand y/z components reflected; no hand mean is added. The viewer still consumes declared absolute rotations and does not infer the source convention. Default smplx-offsets remains unchanged for comparison. Mathematical transform, actual authenticated output and timed-playback checks do not establish source compatibility or ASL comprehension. See output/local-pose-trial/review.md.

0.3.1 re-audit: rotation correspondence does not validate the source motion133 interpretation. The release's body mean alone bends wrists behind the neck; an independent SOKE mean and controlled geometry do not on the same skeleton. The paper describes WHAC body and WiLoR/MANO hands, so applying SOKE's SMPL-X hand-mean convention needs independent evidence. handPose records the assumed conversion, not proof of its source compatibility. Body bends and ASL accuracy remain unresolved. See output/pose-diagnosis/review.md. Close-ups now place the right hand on screen left and left hand on screen right.

Status: extension 0.3.0, 2026-11-14. The complete WebXR hand mesh now receives full source rotations through calibrated bind frames, replacing the lossy anatomical projection. Default SMPL-X hand means are applied once by the backend. Rotation correspondence is checked; identical mesh deformation and ASL meaning are not established.

For each finger joint, the viewer stores the parent and child bind-frame quaternions relative to the wrist. It maps the full source quaternion as `inverse(parentBind) * sourceRotation * childBind`, then interpolates the resulting rotations. No absolute value, discarded axis, heuristic thumb formula or angle clamp remains. Bone translations, scales, original skin weights and mesh proportions are retained.

The backend reads only hands_meanl/hands_meanr from the private neutral NPZ using allow_pickle=False and validates shape, bounds and finite values. It adds the 90 values in axis-angle space after undoing dataset normalization; the operation returns a copy and leaves the raw model array unchanged. Output is tagged handPose=smplx-absolute. The viewer rejects untagged non-calibration clips instead of guessing whether a mean was already applied. Missing private calibration prevents readiness and does not trigger a paid fallback.

Two actual model phrases, 64 frames and both hands' 15 driven joints were compared against independent SciPy rotation chains on the private reference hierarchy. Maximum error was below 0.000011 degrees; bone-length change was zero. See output/model-quality/hand-retarget-report.json and the authenticated HTTP parity check. This tests rotation deltas, not equal geometry or comprehension.

Reference update (extension 0.2.2): the user's existing lockedhead_20230207 neutral NPZ was found locally and copied with matching SHA-256 to models/smplx. Official SMPL-X LBS reconstructed two saved motion sequences on CPU. The model's rest wrists and nose confirm +X left, +Y up and +Z front, matching the viewer. The extra body-axis reflection introduced in 0.2.0 was removed. The actual browser conversion matches the original body rotations on that same reference skeleton. ASL meaning remains unresolved. See output/model-quality/reference-report.json.

## Current display repair

- Direction correction: front-facing signer's L joints are +X and R -X; asset alignment is `Rz(-side*pi/2) * Rx(pi)`, with outward fingertips, downward palms and forward thumbs in T pose. Since 0.2.2 body/wrist rotations preserve `(x,y,z)` in the source basis. The earlier reflection test only checked mathematical self-consistency and failed to validate the source convention; it has been replaced with shoulder/elbow direction checks and an actual reference comparison.
- Use the unmodified `generic-hand` left/right GLBs from WebXR Input Profiles, revision `f4992299601614adbfefd398dc8e281556bb7444`, under the assets package's MIT license. Two files total 188,576 bytes. Source, license and models ship in `extension/avatar/assets/`.
- Preserve mesh proportions, original skin weights and inverse bind matrices. Reparent the source's flat tracking joints into finger chains using world-transform-preserving attachment. Retain all 25 joints, driving 15 finger joints per hand; metacarpals maintain the connected palm.
- Preserve each joint's bind-frame orientation and transform all three source axes into it. Source-oriented left/right curls and rotated-wrist chains are tested. Bone translations and scales are not animated, preventing changes in finger length.
- The prior z-magnitude/hinge projection was removed in 0.3.0. Source x/y twist and splay, negative angles and thumb rotation are retained. Whether the supplied motion is anatomically plausible remains a separate property of the model output.
- The viewer always shows `Finger motion adapted · ASL unverified`. It keeps the existing source-mapping warning, body/wrist motion, interpolation, ordering and caption behavior. No preset sign replaces a source phrase, and no claim of verified ASL is made.
- Runtime assets and their Three.js loader are local. The existing private SMPL-X reference remains in ignored model storage and is not bundled. No agreement was accepted on the user's behalf, and no image generation or paid call is introduced.

Verification uses the actual assets: original bind stability, normalized skin weights, palmward source-oriented curls, constant bone lengths, sign/axis preservation, independent thumb motion, source-reference rotation chains and finite deformations. Front/side calibration images are synthetic poses, not sign language. The original reference mesh and current Avatar are also rendered side by side from the same source frames; unusual arms-behind-body poses appear in the reference too. User acceptance and fluent ASL evaluation remain outstanding.

## Confirmed mismatch in the rejected implementation

1. RoboSTAR adopts the SOKE motion representation. SOKE restores the removed 36 body parameters, then supplies the 45-value left/right hand pose blocks to its SMPL-X model. The current joint ordering agrees with that code; no ordering fix has been established.
2. SOKE constructs SMPL-X without overriding `flat_hand_mean`, whose official default is false. The official model adds its stored mean hand pose to the input pose before skinning. The rejected renderer converted each raw three-value block directly into a quaternion, without that model-specific mean. Dataset `mean133.npy` is a normalization statistic, not that SMPL-X hand pose mean; the worker already undoes dataset normalization.
3. The rejected hand offsets, thumb direction and skin weights were hand-authored. They did not come from the SMPL-X template, joint regressor, bind geometry or corrective shapes. No calibrated source-to-target rest transformation had been established. A smoother surface did not correct those mismatches.

This establishes concrete reasons the direct mapping cannot be called calibrated. The exact contribution of each mismatch to each visible deformation has not yet been measured against the reference model.

## Exact source-model validation still outstanding

The compatible neutral NPZ is now present in models/smplx/SMPLX_NEUTRAL.npz. SHA-256: `43d8f3a1375d7c5baae207870a5d51def0f7e6b507df709b4937598b5e7d965d`, 137,106,406 bytes. It came from the user's existing Downloads/smplx_lockedhead_20230207 folder, not a new model download. This variant is not established as the identical asset used during RoboSTAR training. The folder is ignored and must not be placed into the extension ZIP or published. No agreement was accepted on the user's behalf. Any later distribution of licensed assets requires a separate permitted-use decision.

Source rotation correspondence and a private mesh comparison are now recorded. Fingertip positions, contacts, mesh corrective shapes, full face expression and language comprehension remain to validate. The source model still produces unusual poses when interpreted in the declared SOKE layout; further reference and release-convention checks are needed before claiming useful ASL.

No new AI model training or image generation is needed to obtain this reference. A compatible rig establishes rendering correspondence, not ASL translation accuracy. Fluent ASL evaluation remains separate.

## Source evidence inspected

- RoboSTAR: https://github.com/zyjOrz/RoboSTAR (Acknowledgements: SOKE representation).
- SOKE feature restoration: https://github.com/2000ZRL/SOKE/blob/main/vis_mesh.py (`feats2joints`).
- SOKE model construction: https://github.com/2000ZRL/SOKE/blob/main/mGPT/utils/human_models.py (`SMPLX.__init__`, `get_coord`).
- SMPL-X mean-pose handling: https://github.com/vchoutas/smplx/blob/main/smplx/body_models.py (`flat_hand_mean`, `create_mean_pose`, `full_pose += self.pose_mean`).
- Model access: https://smpl-x.is.tue.mpg.de/ and https://github.com/vchoutas/smplx#downloading-the-model.
- Terms: https://smpl-x.is.tue.mpg.de/modellicense.html.
