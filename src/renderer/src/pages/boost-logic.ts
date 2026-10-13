/** The game the Boost page shows: the one that was picked if it still exists, otherwise the first game. */
export function resolveBoostGameId(pickedId: string, games: readonly { id: string }[]): string {
  return games.some((g) => g.id === pickedId) ? pickedId : (games[0]?.id ?? '')
}
