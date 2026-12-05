import copy
import importlib
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
rules = importlib.import_module('redo-mfd-arms')


def sample():
    left = [[78, 111]] * 21
    right = [[35, 74]] * 21
    left[8], left[12], left[16], left[20] = [38,110], [39,113], [42,117], [46,121]
    right[12] = [38, 42]
    return dict(width=100, body=[[130,60,0],[30,60,0],[154,131,0],[35,140,-32],[78,111,-6],[35,74,-37]],
                world_z=[0,0,0,-.22,-.06,-.25],face=[[54,40],[90,40],[65,61],[80,61]],
                hands=[dict(xy=left,cost=.12,spatial=[[0,0,0]]*21),
                       dict(xy=right,cost=.12,spatial=[[0,0,0]]*21)])


class ArmRules(unittest.TestCase):
    def test_depth_order_requires_sustained_agreement(self):
        frames=[sample() for _ in range(11)]
        targets=rules.arm_targets(frames)
        self.assertTrue(targets)
        self.assertTrue(all(t['mode']=='behind-forearm' and t['side']=='left' for t in targets))
        self.assertEqual(targets[0]['weight'],.25)
        self.assertEqual(targets[-1]['weight'],.25)
        conflict=copy.deepcopy(frames)
        for frame in conflict:
            frame['world_z'][4]=-.30
        self.assertEqual({t['mode'] for t in rules.arm_targets(conflict)},{'raised-arm'})
        self.assertEqual(rules.arm_targets(frames[:3]),[])

    def test_small_projection_gain_keeps_original(self):
        frames=[dict(side='left',mode='raised-arm',weight=1,index=i,before=.10,after=.09) for i in range(6)]
        self.assertEqual(rules.retain_spans(frames),[])
        for frame in frames:
            frame['after']=.048
        self.assertEqual(rules.retain_spans(frames)[0]['frames'],[0,5])


if __name__=='__main__':
    unittest.main()
