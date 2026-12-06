import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
for path in (os.path.join(HERE, '..', '..', 'src', 'agent', 'city-half'), HERE):
    sys.path.insert(0, os.path.abspath(path))
from sim import Harness, Sim, goal, intent, state


def board():
    sim = Sim(9, 9, players=2)
    sim.tile(0, 0, owner=0, army=30, general=0)
    sim.tile(4, 4, owner=0, army=60)
    sim.tile(4, 5, owner=1, army=2, city=True)
    sim.tile(8, 8, owner=1, army=10, general=1)
    return sim


class TaskOnlyTest(unittest.TestCase):
    def test_no_intent_waits_despite_available_city_and_land(self):
        h = Harness(board())
        h.prime()
        for _ in range(5):
            out = h.play()
            self.assertIsNone(out['move'])
            self.assertEqual(out['task']['kind'], 'wait')
            self.assertEqual(out['task']['phase'], 'no_intent')

    def test_auto_and_unknown_goal_never_run_autonomous_policy(self):
        h = Harness(board())
        h.prime()
        for revision, kind in enumerate(('auto', 'teleport'), 1):
            out = h.play(state(intent(goal(kind), revision=revision)))
            self.assertIsNone(out['move'])
            self.assertEqual(out['strategyFeedback']['status'], 'blocked')
            self.assertEqual(out['strategyFeedback']['reason'], 'unsupported_goal:'+kind)

    def test_no_task_does_not_start_defense_or_adjacent_general_capture(self):
        for capture in (False, True):
            sim = board()
            if capture:
                sim.tile(4, 5, owner=1, army=2, general=1)
            else:
                sim.tile(0, 0, owner=0, army=1, general=0)
                sim.tile(1, 0, owner=1, army=30)
                sim.tile(0, 2, owner=0, army=60)
            h = Harness(sim)
            h.prime()
            out = h.step()
            self.assertIsNone(out['move'])
            self.assertIsNone(out['strategyFeedback'])

    def test_blocked_attack_keeps_other_unallocated_armies_idle(self):
        h = Harness(board())
        h.prime()
        active = intent(goal('capture_city', (4, 5)), constraints={
            'avoidTiles': [{'x':4, 'y':5}]})
        for _ in range(3):
            out = h.play(state(active))
            self.assertIsNone(out['move'])
            self.assertEqual(out['strategyFeedback']['status'], 'blocked')

    def test_completed_target_waits_even_with_other_capture_opportunity(self):
        sim = board()
        h = Harness(sim)
        h.prime()
        active = intent(goal('capture_city', (4, 5)))
        first = h.step(state(active))
        self.assertIsNotNone(first['move'])
        sim.apply_move(0, first['move'])
        for _ in range(3):
            out = h.play(state(active))
            self.assertIsNone(out['move'])
            self.assertEqual(out['strategyFeedback']['status'], 'completed')

    def test_clear_expiry_and_invalidation_wait(self):
        for status in ('cancelled', 'expired', 'invalidated', 'stopped'):
            sim = board()
            h = Harness(sim)
            h.prime()
            active = intent(goal('capture_city', (4, 5)))
            self.assertIsNotNone(h.step(state(active))['move'])
            sim.advance()
            out = h.step(state(active, status=status))
            self.assertIsNone(out['move'], (status, out))
            self.assertEqual(out['task']['phase'], 'no_intent')

    def test_expansion_remains_an_explicit_task(self):
        h = Harness(board())
        h.prime()
        out = h.step(state(intent(goal('expand'), preferences={'emphasis':'economy', 'risk':'normal'})))
        self.assertIsNotNone(out['move'])
        self.assertEqual(out['strategyFeedback']['status'], 'following')
        self.assertEqual(out['task']['kind'], 'expand')


class AutonomousWithoutTaskTest(unittest.TestCase):
    def test_idle_and_expired_intent_use_harris(self):
        h = Harness(board(), task_execution={"autonomousWithoutTask": True})
        h.prime()
        idle = h.step()
        self.assertIsNotNone(idle['move'])
        self.assertEqual(idle['diagnostics']['mode'], 'native_auto')
        self.assertIsNone(idle['strategyFeedback'])
        h.sim.advance()
        out = h.step(state(intent(goal('expand'), expires=h.sim.turn)))
        self.assertIsNotNone(out['move'])
        self.assertEqual(out['diagnostics']['mode'], 'native_auto')

    def test_completed_task_keeps_its_constraints(self):
        h = Harness(board(), task_execution={"autonomousWithoutTask": True})
        h.prime()
        active = intent(goal('scout', (4, 4)), constraints={
            'avoidTiles': [{'x':4, 'y':4}],
            'reserves': [{'tile': {'x':0, 'y':0}, 'armies':100}],
        })
        out = h.play(state(active, status='completed'))
        self.assertEqual(out['strategyFeedback']['status'], 'completed')
        self.assertEqual(out['diagnostics']['mode'], 'native_auto')
        self.assertIsNone(out['move'])
        out = h.step(state(active, status='cancelled'))
        self.assertIsNotNone(out['move'])
        self.assertIsNone(out['strategyFeedback'])

    def test_blocked_task_does_not_yield_to_harris(self):
        h = Harness(board(), task_execution={"autonomousWithoutTask": True})
        h.prime()
        active = intent(goal('capture_city', (4, 5)), constraints={
            'avoidTiles': [{'x':4, 'y':5}]})
        out = h.step(state(active))
        self.assertEqual(out['strategyFeedback']['status'], 'blocked')
        self.assertIsNone(out['move'])


class AutonomousWhenBlockedTest(unittest.TestCase):
    def test_other_forces_act_within_constraints_until_same_task_can_resume(self):
        sim = board()
        sim.tile(4, 5, owner=1, army=1000, city=True)
        sim.tile(1, 1, owner=0, army=15)
        h = Harness(sim, task_execution={"autonomousWhenBlocked": True, "allowTaskReinforcement": False})
        h.prime()
        active = intent(goal('capture_city', (4, 5)), constraints={
            'avoidTiles': [{'x':1, 'y':0}],
            'reserves': [{'tile': {'x':0, 'y':0}, 'armies':99}],
        }, preferences={'emphasis':'economy', 'risk':'normal'})
        for _ in range(2):
            out = h.play(state(active))
            self.assertEqual(out['diagnostics']['mode'], 'blocked_autonomous')
            self.assertEqual(out['strategyFeedback']['status'], 'blocked')
            self.assertEqual(out['task']['mainTile'], 40)
            self.assertNotIn(out['move']['from'], {0, 1, *out['task']['allocatedTiles']})
            self.assertNotEqual(out['move']['to'], 1)
        sim.tile(4, 5, owner=1, army=2, city=True)
        resumed = h.step(state(active))
        self.assertEqual(resumed['strategyFeedback']['revision'], active['revision'])
        self.assertEqual(resumed['strategyFeedback']['status'], 'following')
        self.assertEqual((resumed['move']['from'], resumed['move']['to']), (40, 49))


    def test_half_rate_does_not_bank_failed_attempts_or_count_turns_twice(self):
        sim = board()
        h = Harness(sim, task_execution={"autonomousWhenBlocked": True, "blockedAutonomyPercent": 50})
        h.prime()
        target = goal('capture_city', (4, 5))
        deny = {'avoidTiles': [{'x':4, 'y':5}], 'reserves': [
            {'tile': {'x':0, 'y':0}, 'armies':99}, {'tile': {'x':4, 'y':4}, 'armies':99},
        ]}
        denied = state(intent(target, constraints=deny))
        first = h.step(denied)
        self.assertIsNone(first['move'])
        self.assertEqual(first['diagnostics']['blockedAutonomy'], {'opportunities':1, 'attempts':0})
        repeat = h.step(denied)
        self.assertEqual(repeat['diagnostics']['blockedAutonomy'], first['diagnostics']['blockedAutonomy'])
        sim.advance()
        second = h.play(denied)
        self.assertIsNone(second['move'])
        self.assertEqual(second['diagnostics']['blockedAutonomy'], {'opportunities':2, 'attempts':1})
        idle = h.play()
        self.assertEqual(idle['diagnostics']['blockedAutonomy'], second['diagnostics']['blockedAutonomy'])
        allowed = state(intent(target, revision=2, constraints={'avoidTiles': deny['avoidTiles']}))
        third = h.play(allowed)
        self.assertIsNone(third['move'])
        self.assertEqual(third['diagnostics']['blockedAutonomy'], {'opportunities':3, 'attempts':1})
        fourth = h.step(allowed)
        self.assertIsNotNone(fourth['move'])
        self.assertEqual(fourth['diagnostics']['blockedAutonomy'], {'opportunities':4, 'attempts':2})

    def test_continuous_blockage_uses_requested_rate(self):
        for percent, turns in [(0, []), (25, [4, 8]), (75, [2, 3, 4, 6, 7, 8]), (100, list(range(1, 9)))]:
            with self.subTest(percent=percent):
                h = Harness(board(), task_execution={"autonomousWhenBlocked": True, "blockedAutonomyPercent": percent})
                h.prime()
                blocked = state(intent(goal('capture_city', (4, 5)), constraints={'avoidTiles': [{'x':4, 'y':5}]}))
                actual = []
                for opportunity in range(1, 9):
                    out = h.step(blocked)
                    if out['diagnostics']['blockedAutonomy']['attempts'] > len(actual):
                        actual.append(opportunity)
                    h.sim.advance()
                self.assertEqual(actual, turns)


if __name__ == '__main__':
    unittest.main()
