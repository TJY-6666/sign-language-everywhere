import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from bim_review_checklist import build_checklist


class ReviewChecklist(unittest.TestCase):
    def test_previous_recipe_and_rig_check_do_not_sign_off_individual_rules(self):
        checklist = build_checklist({"status": "source_review_applied", "possible_contact": []}, 18)
        self.assertEqual(checklist["conversion_status"], "source_review_applied")
        self.assertEqual([item["rule"] for item in checklist["items"]], list(range(1, 12)))
        for item in checklist["items"]:
            self.assertEqual((item["source_review"], item["avatar_replay_review"]), ("pending", "pending"))
            for ref in item["automatic_hint_refs"]:
                self.assertIn(ref, checklist["automatic_hints"])
        hints = checklist["automatic_hints"]
        self.assertEqual(hints["hand_to_hand_2d"]["state"], "coverage_unknown")
        self.assertEqual(hints["hand_to_face_2d"]["left"]["state"], "not_assessed")
        self.assertEqual(hints["hand_tracking"]["left"]["state"], "not_assessed")

    def test_empty_results_distinguish_partial_observation_from_no_observation(self):
        checklist = build_checklist({
            "missing_observation": {"left": [[0, 3]], "right": []},
            "possible_contact": [], "face_untracked": [[0, 0]],
            "possible_face_proximity_2d": [],
        }, 4)
        hints = checklist["automatic_hints"]
        self.assertEqual(hints["hand_to_hand_2d"]["state"], "no_observable_frames")
        self.assertEqual(hints["hand_to_face_2d"]["left"]["state"], "no_observable_frames")
        self.assertEqual(hints["hand_to_face_2d"]["right"], {
            "state": "no_candidate_in_observed_frames", "observable_frames": 3, "candidates": []})
        self.assertEqual(hints["hand_tracking"]["left"]["intervals"]["missing_observation"], [[0, 3]])
        self.assertEqual(hints["hand_tracking"]["right"]["state"], "no_tracking_interval_reported")

    def test_candidates_keep_source_intervals_and_laterality(self):
        candidate = {"hand": "right", "region": "right_eye", "frames": [2, 3]}
        hints = build_checklist({
            "missing_observation": {"left": [[0, 1]], "right": []},
            "possible_contact": [[2, 3]], "possible_face_proximity_2d": [candidate], "face_untracked": [],
            "held_shape": {"left": [], "right": [[0, 1]]},
        }, 4)["automatic_hints"]
        self.assertEqual(hints["hand_to_face_2d"]["right"]["candidates"], [candidate])
        self.assertEqual(hints["hand_to_face_2d"]["left"]["candidates"], [])
        self.assertEqual(hints["hand_to_hand_2d"], {
            "state": "candidate_reported", "observable_frames": 2, "candidates": [[2, 3]]})
        self.assertEqual(hints["hand_tracking"]["right"]["intervals"]["held_shape"], [[0, 1]])
