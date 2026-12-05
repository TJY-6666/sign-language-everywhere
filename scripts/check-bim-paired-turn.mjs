import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { projectImage } from '../extension/avatar/image-fit.js';
import { validateLandmarks } from '../extension/avatar/landmarks.js';
import { pose, sides, world } from './check-bim-physics.mjs';
import { previewRig } from './bim-preview-rig.mjs';

export const pairedFingerBases = [5,9,13,17];

export function reviewPairedTurns(clip, turns, rig) {
  const rendered = clip.frames.map(frame => {
    pose(rig, frame);
    return rig.hands.map((hand, side) => {
      const [wrist, index, middle, little] = [0, 5, 9, 17].map(i => world(hand.landmarkBones[i]));
      const along = middle.clone().sub(wrist).normalize();
      const normal = index.sub(little).cross(along).normalize().multiplyScalar(side ? 1 : -1);
      const straight = Object.fromEntries(pairedFingerBases.map(base => {
        const chain = hand.landmarkBones.slice(base,base+4).map(world);
        const arc = chain.slice(1).reduce((length,p,j)=>length+p.distanceTo(chain[j]),0);
        return [base, arc>1e-6 ? chain[0].distanceTo(chain[3])/arc : 0];
      }));
      return { x: projectImage(wrist).x, along, normal,
        straight,
        visible: !!frame[sides[side]] && (frame[sides[side] + 'TrackingWeight'] ?? 1) >= .75 };
    });
  });
  return turns.flatMap(turn => reviewTurn(rendered, turn));
}

function reviewTurn(rendered, { gather, open, crossings, gaps, open_gap: openGap, gather_straight: straight = [[],[]] }) {
  const first = gather[0], last = open.at(-1);
  assert(gather.length >= 3 && open.length >= 3 && first >= 0 && last < rendered.length);
  const findings = [];
  function flag(issue, badFrames, minimum = 1) {
    if (badFrames.length >= minimum) findings.push({ issue, frames: badFrames });
  }
  const spread = i => rendered[i][0].x - rendered[i][1].x;
  flag('paired_turn_tracking_missing',
    rendered.slice(first, last + 1).flatMap((pair, j) => pair.some(h => !h.visible) ? [first + j] : []), 2);
  flag('paired_palms_too_far_apart', gather.filter((i, j) => spread(i) > gaps[j] + .065), 2);
  flag('paired_palms_not_upright_inward', gather.filter(i => rendered[i].some(({ along, normal }, side) =>
    along.y < .78 || normal.x * (side ? 1 : -1) < .62)), 2);
  flag('paired_straight_fingers_curl_on_gather', gather.filter(i =>
    rendered[i].some((hand, n) => straight[n].some(base => hand.straight[base] < .86))), 2);
  const transition = Array.from({length: open[0] - gather.at(-1) + 1}, (_, j) => gather.at(-1) + j);
  flag('paired_palm_turns_down_or_back', transition.filter(i => rendered[i].some(({ normal }, side) => {
    const previous = rendered[i - 1]?.[side]?.normal;
    return normal.y < -.48 || (i > transition[0] && previous?.z - normal.z > .42);
  })));
  // A single bad frame can undo the shared motion even when both palms recover by the next frame.
  const turnAt = sides.map((_, side) => [...transition, ...open].find(i => i > gather.at(-1)
    && rendered[i][side].normal.z >= .62 && rendered[i + 1]?.[side]?.normal.z >= .52));
  if (turnAt.some((i, side) => i === undefined || Math.abs(i - crossings[side]) > 2)
      || Math.abs(turnAt[0] - turnAt[1]) > 2) {
    findings.push({ issue: 'paired_palms_turn_at_different_times', frames: [transition[0], open[0]],
      source_turn: crossings, avatar_turn: turnAt });
  }
  flag('paired_palms_fail_to_open_forward', open.filter(i => spread(i) < openGap * .71 ||
    rendered[i].some(({ along, normal }, side) => along.x * (side ? -1 : 1) < .66 || normal.z < .68)), 2);
  return findings;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const buffered = [];
  for await (const part of process.stdin) buffered.push(part);
  const { clip, turns } = JSON.parse(Buffer.concat(buffered));
  validateLandmarks(clip);
  console.log(JSON.stringify(reviewPairedTurns(clip, turns, await previewRig(clip))));
}
