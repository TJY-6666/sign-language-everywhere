"""Build a per-recording worksheet from the converter's source-image evidence."""


RULES = (
    ("接触部位与时段", ("hand_to_hand_2d", "hand_to_face_2d")),
    ("碰上、维持、放开和穿模", ("hand_to_hand_2d", "hand_to_face_2d", "avatar_projection")),
    ("手对脸的部位和距离", ("hand_to_face_2d", "avatar_projection")),
    ("逐根手指的手形", ("hand_tracking", "avatar_projection")),
    ("分别核对手形、掌向和路线", ("hand_tracking", "avatar_projection")),
    ("遮挡、翻面与重追踪", ("hand_tracking",)),
    ("幅度、方向和节奏", ("avatar_projection",)),
    ("手腕路线、肘与可达范围", ("avatar_projection",)),
    ("松手顺序、回收与停位", ("hand_tracking", "avatar_projection")),
    ("头部、表情与双手的时序", ()),
    ("完整原片与角色同步回放", ()),
)


def present_frames(ranges, frame_count):
    if ranges is None:
        return None
    missing = {i for start, end in ranges for i in range(start, end + 1)}
    return set(range(frame_count)) - missing


def projection(field_present, candidates, available):
    if not field_present:
        state = "not_assessed"
    elif candidates:
        state = "candidate_reported"
    elif available is None:
        state = "coverage_unknown"
    elif not available:
        state = "no_observable_frames"
    else:
        state = "no_candidate_in_observed_frames"
    return {"state": state, "observable_frames": None if available is None else len(available),
            "candidates": candidates}


def build_checklist(review, frame_count):
    """Keep machine hints separate from evidence of an actual source/rig comparison."""
    sides = ("left", "right")
    missing = review.get("missing_observation", {})
    tracked = {side: present_frames(missing.get(side), frame_count) for side in sides}
    both = None if None in tracked.values() else tracked["left"] & tracked["right"]
    face = present_frames(review.get("face_untracked"), frame_count)
    face_candidates = review.get("possible_face_proximity_2d", [])
    facial = {}
    for side, hand in tracked.items():
        observable = None if face is None or hand is None else hand & face
        facial[side] = projection("possible_face_proximity_2d" in review,
                                  [c for c in face_candidates if c["hand"] == side], observable)

    evidence = ("missing_observation", "handshape_uncertain", "low_agreement", "held_shape",
                "reconstructed_no_observation", "recovered_by_wrist_crop", "untracked")
    tracking = {}
    for side in sides:
        signals = {key: review[key][side] for key in evidence if side in review.get(key, {})}
        if any(signals.values()):
            state = "tracking_intervals_reported"
        elif tracked[side] is not None:
            state = "no_tracking_interval_reported"
        else:
            state = "coverage_unknown" if signals else "not_assessed"
        tracking[side] = {"state": state, "intervals": signals}
    hints = {
        "hand_to_hand_2d": projection("possible_contact" in review, review.get("possible_contact", []), both),
        "hand_to_face_2d": facial,
        "hand_tracking": tracking,
    }
    hints["avatar_projection"] = {
        "state": "source_and_avatar_2d_only" if "avatar_projection_error" in review else "not_assessed",
        "scope": "stored_frames_front_projection" if "avatar_projection_error" in review else None,
        "intervals": review.get("avatar_projection_error", {}),
    }
    return {
        "frame_count": frame_count,
        "fps": review.get("fps"),
        "frame_ranges": "zero_based_inclusive",
        "conversion_status": review.get("status"),
        "automatic_hints": hints,
        "items": [{"rule": number, "check": name, "automatic_hint_refs": list(refs),
                   "source_review": "pending", "avatar_replay_review": "pending", "findings": []}
                  for number, (name, refs) in enumerate(RULES, 1)],
    }
