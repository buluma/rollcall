// The masonry layout (RC-193): every card goes to the column that is shortest so
// far, and to the first of those that are equal. So cards of one shape form
// plain rows, and a card never moves when more of them are added after it.

/**
 * @param {number[]} heights Of the cards, in order.
 * @param {number} columnCount
 * @param {number} gap Between cards, in both directions.
 * @returns {{places: {column: number, top: number}[], height: number}}
 */
export function placeMasonry(heights, columnCount, gap) {
  const ends = Array.from({ length: Math.max(1, columnCount) }, () => 0);
  const places = heights.map((height) => {
    const column = ends.indexOf(Math.min(...ends));
    const top = ends[column];
    ends[column] = top + height + gap;
    return { column, top };
  });
  return { places, height: Math.max(0, Math.max(...ends) - gap) };
}
