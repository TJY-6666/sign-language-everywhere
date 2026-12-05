"""Keep selected source examples; erase classroom actions from packaged tracks."""
import argparse
import json
from pathlib import Path

REST = [[.225, 1.3, 0], [-.225, 1.3, 0], [.35, 1.05, 0], [-.35, 1.05, 0], [.42, .82, .08], [-.42, .82, .08]]


def select_tracks(source, destination, selection_path=None):
    selection_path = selection_path or Path(__file__).with_name('demo-selection.json')
    selection = json.loads(selection_path.read_text(encoding='utf8'))
    intervals = selection['intervals']
    assert selection['method'] == 'manual-source-intervals' and selection['videoId'] == 'DaMjr4AfYA0' and intervals
    previous = 0
    for item in intervals:
        assert previous <= item['start'] < item['end'] <= 300 and isinstance(item['label'], str) and item['label'].strip()
        previous = item['end']
    timeline = json.loads((source / 'timeline.json').read_text(encoding='utf8'))
    assert timeline['videoId'] == selection['videoId']
    destination.mkdir(parents=True, exist_ok=True)
    selected, erased = 0, 0
    for chunk in timeline['chunks']:
        clip = json.loads((source / chunk['file']).read_text(encoding='utf8'))
        for index, frame in enumerate(clip['frames']):
            time = round(chunk['start'] + index / clip['fps'], 6)
            included = any(item['start'] <= time < item['end'] for item in intervals)
            if included:
                assert frame.get('selected') is not False, 'Regenerate from the original capture, not an already filtered-out frame'
                frame['selected'] = True
                selected += index < len(clip['frames']) - 1
            else:
                clip['frames'][index] = {'pose': REST, 'left': None, 'right': None, 'tracked': False, 'selected': False}
                erased += index < len(clip['frames']) - 1
        (destination / chunk['file']).write_text(json.dumps(clip, separators=(',', ':')), encoding='utf8')
    timeline.update(version=2, selection=selection)
    (destination / 'timeline.json').write_text(json.dumps(timeline, separators=(',', ':')), encoding='utf8')
    return {'selectedIntervals': len(intervals), 'selectedFrames': selected, 'erasedClassroomFrames': erased, 'selectedSeconds': selected / 20, 'linguisticallyReviewed': False}


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--input', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    print(json.dumps(select_tracks(args.input, args.output)))
