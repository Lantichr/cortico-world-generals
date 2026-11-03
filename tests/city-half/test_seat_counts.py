"""Seat counts above the upstream 16-slot containers, through the real adapter/backend."""
import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
IMPL = os.path.abspath(os.path.join(HERE, "..", "..", "src", "agent", "city-half"))
if IMPL not in sys.path:
    sys.path.insert(0, IMPL)

from adapter import Adapter  # noqa: E402


def slots(player_count):
    return max(16, player_count + 4)


def observation(player_count, player_index, turn=1):
    width, height = 12, 3
    size = width * height
    return {
        "width": width, "height": height, "playerIndex": player_index, "playerCount": player_count,
        "turn": turn, "cities": [], "modifiers": [], "teams": list(range(player_count)),
        "terrain": [index if index < player_count else -1 for index in range(size)],
        "armies": [10 if index < player_count else 0 for index in range(size)],
        "generals": list(range(player_count)),
        "scores": [{"i": index, "total": 10, "tiles": 1, "dead": False} for index in range(player_count)],
    }


def negative_observation(player_count, player_index, turn=1, flipped=False):
    """Last seat owns tile 37; neutral/mountain/fog/obstacle occupy distinct tail tiles."""
    width, height = 8, 5
    size = width * height
    terrain = [-1] * size
    armies = [0] * size
    for index in range(player_count):
        terrain[index] = index
        armies[index] = 10
    terrain[player_count + 1] = -2       # mountain
    terrain[player_count + 2] = -3       # fog
    terrain[player_count + 3] = -4       # obstacle
    terrain[37] = player_count - 1       # last seat owns a second, non-general tile
    armies[37] = 7
    if flipped:
        terrain[37] = -1                 # it becomes neutral
        armies[37] = 0
        terrain[player_count] = player_count - 1  # neutral becomes last seat
        armies[player_count] = 5
    return {
        "width": width, "height": height, "playerIndex": player_index, "playerCount": player_count,
        "turn": turn, "cities": [], "modifiers": [], "teams": list(range(player_count)),
        "terrain": terrain, "armies": armies,
        "generals": list(range(player_count)),
        "scores": [{"i": index, "total": 10 + (7 if index == player_count - 1 else 0),
                    "tiles": 1 + (1 if index == player_count - 1 else 0), "dead": False}
                   for index in range(player_count)],
    }


def run(player_count, player_index):
    adapter = Adapter()
    game_id = "seats-%d-%d" % (player_count, player_index)
    adapter.init({"gameId": game_id,
                  "playerIndex": player_index, "playerCount": player_count,
                  "width": 12, "height": 3, "mode": "standard", "seed": 33, "controlEpoch": 1})
    # The pinned Map applies the first frame only on the subsequent update.
    adapter.step({"observation": observation(player_count, player_index, 1),
                  "context": {"gameId": game_id, "controlEpoch": 1, "revision": 1}})
    result = adapter.step({"observation": observation(player_count, player_index, 2),
                           "context": {"gameId": game_id, "controlEpoch": 1, "revision": 2}})
    return adapter, result


def run_negative(player_count, player_index):
    adapter = Adapter()
    game_id = "negative-%d-%d" % (player_count, player_index)
    adapter.init({"gameId": game_id,
                  "playerIndex": player_index, "playerCount": player_count,
                  "width": 8, "height": 5, "mode": "standard", "seed": 33, "controlEpoch": 1})
    adapter.step({"observation": negative_observation(player_count, player_index, 1),
                  "context": {"gameId": game_id, "controlEpoch": 1, "revision": 1}})
    adapter.step({"observation": negative_observation(player_count, player_index, 2),
                  "context": {"gameId": game_id, "controlEpoch": 1, "revision": 2}})
    return adapter


def indexes(tiles):
    return sorted(tile.y * 8 + tile.x for tile in tiles)


def tile_at(game, index):
    return game.grid[index // 8][index % 8]


class SeatCountTest(unittest.TestCase):
    def test_16_17_32_33_seats_keep_the_highest_seat(self):
        for player_count in (16, 17, 32, 33):
            for player_index in {player_count - 1}:
                with self.subTest(player_count=player_count, player_index=player_index):
                    adapter, result = run(player_count, player_index)
                    game = adapter.game
                    self.assertEqual(len(game.tiles), slots(player_count))
                    self.assertEqual(len(game.generals), slots(player_count))
                    self.assertEqual(len(game.scores), player_count)
                    self.assertEqual(game.scores[player_index]["i"], player_index)
                    self.assertIsNotNone(game.generals[player_index])
                    self.assertTrue(game.generals[player_index].isGeneral)
                    self.assertEqual(game.generals[player_index].tile, player_index)
                    self.assertIn(game.generals[player_index], game.tiles[player_index])
                    # The last enemy seat must remain addressable, not be truncated to 16.
                    self.assertIsNotNone(game.generals[player_count - 1])
                    self.assertEqual(game.generals[player_count - 1].tile, player_count - 1)
                    self.assertIn(game.generals[player_count - 1], game.tiles[player_count - 1])
                    self.assertEqual(game.scores[player_count - 1]["i"], player_count - 1)
                    self.assertEqual(result["stepObservedTurn"], 2)

    def test_33_seats_keep_the_33rd_enemy_for_seat_zero(self):
        adapter, result = run(33, 0)
        game = adapter.game
        self.assertEqual(len(game.tiles), slots(33))
        self.assertEqual(len(game.generals), slots(33))
        self.assertEqual(len(game.scores), 33)
        self.assertEqual(game.generals[32].tile, 32)
        self.assertIn(game.generals[32], game.tiles[32])
        self.assertEqual(game.scores[32]["i"], 32)
        self.assertEqual(game.tiles[0][0].tile, 0)
        self.assertEqual(result["stepObservedTurn"], 2)

    def test_33_seats_work_for_a_middle_seat_above_16(self):
        adapter, result = run(33, 20)
        game = adapter.game
        self.assertEqual(len(game.generals), slots(33))
        self.assertEqual(game.generals[20].tile, 20)
        self.assertIn(game.generals[20], game.tiles[20])
        self.assertEqual(game.scores[20]["i"], 20)
        # Seat 32 is enemy information from seat 20's view and must still be present.
        self.assertEqual(game.generals[32].tile, 32)
        self.assertIn(game.generals[32], game.tiles[32])
        self.assertEqual(game.scores[32]["i"], 32)
        self.assertEqual(result["stepObservedTurn"], 2)

    def test_negative_terrain_has_tail_buckets_for_16_17_32_33(self):
        for player_count in (16, 17, 32, 33):
            last = player_count - 1
            with self.subTest(player_count=player_count):
                adapter = run_negative(player_count, last)
                game = adapter.game
                self.assertEqual(len(game.tiles), slots(player_count))
                self.assertEqual(len(game.generals), slots(player_count))
                # Before the ownership change: the last seat bucket holds only its tiles.
                self.assertEqual(indexes(game.tiles[last]), sorted([last, 37]))
                self.assertTrue(all(tile.tile == last for tile in game.tiles[last]))
                for player in range(player_count):
                    self.assertTrue(all(tile.tile == player for tile in game.tiles[player]),
                                    (player_count, player))
                # Negative terrain has its own tail capacity; it is not the last player's bucket.
                self.assertIsNot(game.tiles[-1], game.tiles[last])
                self.assertNotIn(37, indexes(game.tiles[-1]))
                self.assertEqual(tile_at(game, player_count).tile, -1)
                self.assertEqual(tile_at(game, player_count + 1).tile, -2)
                self.assertEqual(tile_at(game, player_count + 2).tile, -3)
                self.assertEqual(tile_at(game, player_count + 3).tile, -4)
                for player in range(player_count):
                    for index in (player_count, player_count + 1, player_count + 2, player_count + 3):
                        self.assertNotIn(tile_at(game, index), game.tiles[player])
                for offset, terrain in ((-1, -1), (-2, -2), (-3, -3), (-4, -4)):
                    self.assertTrue(all(tile.tile == terrain for tile in game.tiles[offset]),
                                    (player_count, offset))

                # Flip one owned tile to neutral and one neutral tile to the last seat.
                game_id = "negative-%d-%d" % (player_count, last)
                adapter.step({"observation": negative_observation(player_count, last, 3, flipped=True),
                              "context": {"gameId": game_id, "controlEpoch": 1, "revision": 3}})
                game = adapter.game
                self.assertEqual(indexes(game.tiles[last]), sorted([last, player_count]))
                self.assertTrue(all(tile.tile == last for tile in game.tiles[last]))
                self.assertNotIn(37, indexes(game.tiles[last]))
                self.assertNotIn(player_count, indexes(game.tiles[-1]))
                self.assertTrue(all(tile.tile == -1 for tile in game.tiles[-1]))

    def test_2_and_4_seats_keep_len_16_and_negative_tail(self):
        for player_count in (2, 4):
            with self.subTest(player_count=player_count):
                adapter = run_negative(player_count, 0)
                game = adapter.game
                self.assertEqual(len(game.tiles), 16)
                self.assertEqual(len(game.generals), 16)
                self.assertIsNot(game.tiles[-1], game.tiles[0])
                self.assertTrue(all(tile.tile >= 0 for tile in game.tiles[0]))
                self.assertEqual(tile_at(game, player_count).tile, -1)
                self.assertEqual(tile_at(game, player_count + 1).tile, -2)
                self.assertEqual(tile_at(game, player_count + 2).tile, -3)
                self.assertEqual(tile_at(game, player_count + 3).tile, -4)
                for offset, terrain in ((-1, -1), (-2, -2), (-3, -3), (-4, -4)):
                    self.assertTrue(all(tile.tile == terrain for tile in game.tiles[offset]))


if __name__ == "__main__":
    unittest.main()
