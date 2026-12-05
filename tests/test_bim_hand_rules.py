"""Exercise the converter with controlled detector observations at 20 fps."""

import json
import runpy
import subprocess
import sys
import unittest
from pathlib import Path

import numpy as np
from scipy.spatial.transform import Rotation

SCRIPTS = Path(__file__).resolve().parents[1] / "scripts"
sys.path.insert(0, str(SCRIPTS))
from bim_image_fit import FINGERS, eye_candidate, fist_underfolded, restore_fist_spans, support, visible_fist
from bim_visual_audit import add_visual_audit

convert = runpy.run_path(str(SCRIPTS / "bim-video-to-landmarks.py"))["convert_observations"]

# A normalized palm expressed in the converter's local coordinate frame.
OPEN = np.zeros((21, 3))
for finger, x in enumerate([.6, .4, 0, -.25, -.5]):
    start = 1 + 4 * finger
    OPEN[start:start + 4, 0] = x
    OPEN[start:start + 4, 1] = [1, 1.3, 1.6, 1.9]
CURLED = OPEN.copy()
CURLED[[4, 8, 12, 16, 20], 1] = .6


def candidates(shape=OPEN, degrees=0, views=2, pixel_offset=0):
    turn = Rotation.from_euler("z", degrees, degrees=True)
    observed = turn.apply(shape)[:, :2] + [pixel_offset, 0]
    return [(turn, shape.copy(), .1, observed.copy()) for _ in range(views)]


def run(right, left=None):
    body = np.array([[50, 0, 0], [-50, 0, 0], [50, 50, 0], [-50, 50, 0],
                     [100, 100, 0], [-100, 100, 0]], dtype=float)
    if left is None:
        left = [[] for _ in right]
    return convert([(body.copy(), [a, b]) for a, b in zip(left, right)], "test", "fixture")


class HandRules(unittest.TestCase):
    def test_four_finger_rule_requires_visible_return_on_each_finger(self):
        xy = OPEN[:, :2] * 32
        for start in FINGERS:
            xy[start + 2:start + 4, 1] = [38, 28]
        self.assertTrue(visible_fist(xy))
        pinch = xy.copy()
        pinch[4] = pinch[8]
        self.assertFalse(visible_fist(pinch))
        xy[8] = OPEN[8, :2] * 32
        self.assertFalse(visible_fist(xy))
        self.assertFalse(visible_fist(OPEN[:, :2] * 32))

    def test_four_finger_repair_preserves_thumb_palm_and_lengths_until_release(self):
        for side in ("left", "right"):
            with self.subTest(side=side):
                frames = [{side: OPEN.tolist()} for _ in range(9)]
                self.assertFalse(restore_fist_spans(frames, side, [True]*3+[False]*6))
                edits = restore_fist_spans(frames, side, [False]+[True]*7+[False])
                self.assertEqual(edits, [{"rule": "fold-four-fingers", "side": side, "frames": [1,7]}])
                np.testing.assert_array_equal(frames[0][side], OPEN)
                np.testing.assert_array_equal(frames[-1][side], OPEN)
                hand = np.array(frames[4][side])
                np.testing.assert_array_equal(hand[[0,1,2,3,4,*FINGERS]], OPEN[[0,1,2,3,4,*FINGERS]])
                for i in FINGERS:
                    np.testing.assert_allclose(np.linalg.norm(np.diff(hand[i:i+4],axis=0),axis=1), .3)
                self.assertFalse(fist_underfolded(hand, side))

    def test_occluded_hold_review_requires_bounding_proximity_and_no_visible_separation(self):
        body = np.array([[50,0],[-50,0],[50,40],[-50,40],[15,70],[-15,70]])
        for middle_distance, expected in ((0, True), (50, False)):
            left = [candidates() for _ in range(5)]
            right = [candidates(), [], candidates(pixel_offset=middle_distance), [], candidates()]
            data = [{"hands":1}, {}, {}, {}, {"hands":1}]
            tracks = [[row[0] if row else None for row in side] for side in (left,right)]
            add_visual_audit(data, [(body, pair) for pair in zip(left,right)], tracks, [None]*5, 20)
            self.assertEqual([bool(row.get("occluded_hold")) for row in data],
                             [False, expected, expected, expected, False])

    def test_projection_report_separates_alerts_and_keeps_short_candidates(self):
        def frame(lowered):
            pose = [[.185, 0, 0], [-.185, 0, 0], [.465, 0, 0], [-.465, 0, 0], [.715, 0, 0], [-.715, 0, 0]]
            if lowered:
                pose[2], pose[4] = [.185, -.28, 0], [.185, -.53, 0]
            return {"pose": pose, "left": None, "right": None}

        baseline = [frame(i < 4) for i in range(13)]
        fitted = [frame(2 <= i < 6) for i in range(13)]
        evidence = [{"wrists": {"left": [.755, 0, 1]}} if i != 6 else {} for i in range(13)]
        evidence[0]["eye_candidates"] = {"right": True}
        result = subprocess.run(
            ["node", str(SCRIPTS / "bim-projection-report.mjs")],
            input=json.dumps({"clip": {"format": "landmarks-v1", "fps": 20, "frames": fitted},
                              "baseline": baseline, "evidence": evidence}),
            text=True, capture_output=True, check=True,
        )
        report = json.loads(result.stdout)
        wrist = report["wrist_path_error"]["left"]
        self.assertEqual(wrist["resolved"], [[0, 1]])
        self.assertEqual(wrist["persistent"], [[2, 3]])
        self.assertEqual(wrist["introduced"], [[4, 5]])
        self.assertEqual(report["wrist_travel_projection_error"]["left"]["observable_ranges"], [[5, 5], [12, 12]])
        eye = report["eye_proximity_error"]["right"]
        self.assertEqual(eye["observation_state"], "limited_support")
        self.assertEqual(eye["unsupported_candidate_ranges"], [[0, 0]])
        self.assertEqual(eye["before"], [])
        self.assertEqual(eye["remaining"], [])

    def test_eye_candidate_uses_visible_extension_and_needs_a_sustained_run(self):
        face = np.zeros((468, 2))
        face[[33, 130, 145, 246, 7, 163, 226, 111]] = (100, 100)
        face[[263, 359, 374, 466, 249, 390, 446, 340]] = (180, 100)
        points = np.full((21, 2), 400.0)
        points[8] = (82, 103)
        region, point, _ = eye_candidate(face, (points, .8, [.9, .25, .2, .1]))
        self.assertEqual((region, point), ("right_eye", 8))
        self.assertIsNone(eye_candidate(face, (points, .8, [.25]*4)))
        self.assertEqual(support([True, True, False, True, True, True]), {3: 1/3, 4: 2/3, 5: 1/3})

    def test_templates_need_three_distinct_reliable_frames(self):
        for views in ((9,), (9, 9), (9, 9, 1), (2, 2, 2)):
            with self.subTest(views=views):
                _, audit = run([candidates(views=v) for v in views])
                used = audit["preset_frames"]["right"]
                self.assertEqual(bool(used), views == (2, 2, 2))
                if views == (9, 9, 1):
                    self.assertIn([2, 2], audit["handshape_uncertain"]["right"])

    def test_palm_can_turn_as_fingers_hold_then_change_shape(self):
        initial = [candidates(degrees=angle) for angle in (0, 0, 15, 40, 70, 90, 90)]
        ending = [candidates(CURLED, 90) for _ in range(4)]
        clip, _ = run(initial + ending)
        def palm(frame):
            hand = np.array(clip["frames"][frame]["right"])
            return (hand - hand[0]) / np.linalg.norm(hand[9] - hand[0])
        a, b, end = palm(0), palm(6), palm(-1)
        np.testing.assert_allclose(np.linalg.norm(a, axis=1), np.linalg.norm(b, axis=1), atol=.001)
        self.assertLess(np.dot(a[9], b[9]), .1)
        self.assertLess(np.linalg.norm(end[8]), np.linalg.norm(b[8]) - .8)

    def test_same_shape_gap_is_bounded_by_reliable_endpoint_distance(self):
        for distance in (10, 11):
            with self.subTest(distance=distance):
                right = [candidates() for _ in range(3)] + [[] for _ in range(distance - 1)] + [candidates()]
                clip, audit = run(right)
                gap = [3, len(right)-2]
                if distance == 10:
                    self.assertEqual(audit["held_shape"]["right"], [gap])
                    self.assertTrue(all(f["right"] is not None for f in clip["frames"][3:-1]))
                else:
                    self.assertFalse(audit["held_shape"]["right"])
                    self.assertIn(gap, audit["handshape_uncertain"]["right"])
                    self.assertTrue(all(f["right"] is None for f in clip["frames"][3:-1]))

    def test_occluded_same_shape_keeps_finger_lengths_as_palm_turns(self):
        right = [candidates() for _ in range(3)] + [[] for _ in range(3)]
        right += [candidates(degrees=80) for _ in range(3)]
        clip, audit = run(right)
        self.assertEqual(audit["held_shape"]["right"], [[3, 5]])
        lengths = np.linalg.norm(OPEN[8])
        headings = []
        for f in clip["frames"][3:6]:
            hand = np.asarray(f["right"])
            palm = hand[9] - hand[0]
            self.assertAlmostEqual(np.linalg.norm(hand[8]-hand[0])/np.linalg.norm(palm), lengths, places=3)
            headings.append(np.rad2deg(np.arctan2(-palm[0], palm[1])))
        self.assertTrue(0 < headings[0] < headings[1] < headings[2] < 80)

    def test_unobserved_hand_is_not_invented_between_different_or_unconfirmed_shapes(self):
        for before, after in (([OPEN]*3, [CURLED]*3), ([OPEN], [OPEN])):
            with self.subTest(distinct=after[0] is CURLED):
                clip, audit = run([candidates(s) for s in before] + [[]] + [candidates(s) for s in after])
                gap = len(before)
                self.assertEqual(audit["held_shape"]["right"], [])
                self.assertIn([gap, gap], audit["handshape_uncertain"]["right"])
                self.assertIsNone(clip["frames"][gap]["right"])

    def test_projected_overlap_creates_a_review_candidate_only(self):
        right = [candidates(pixel_offset=distance) for distance in (10, 0, 0, 10)]
        clip, audit = run(right, left=[candidates() for _ in right])
        self.assertEqual(audit["possible_contact"], [[1, 2]])
        self.assertTrue(all("contact" not in f and "cheekContact" not in f for f in clip["frames"]))


if __name__ == "__main__":
    unittest.main()
