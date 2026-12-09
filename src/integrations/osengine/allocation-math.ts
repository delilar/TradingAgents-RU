// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";

export const allocationSettings = z.strictObject({
  period: z.enum(["week", "month"]),
  correlation: z.enum(["pearson", "spearman"]),
  covariance: z.enum(["sample", "shrinkage"]),
  linkage: z.enum(["single", "complete", "average", "ward"]),
  min_correlation: z.number().min(0).max(1),
});
export type ModelSettings = z.infer<typeof allocationSettings>;
export type ReturnSeries = { id: string; returns: number[] };
type Cluster = { id: number; leaves: number[] };
type Merge = { left: number; right: number; distance: number; size: number };

const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);

function ranks(values: number[]) {
  const ordered = values.map((value, i) => ({ value, i })).sort((a, b) => a.value - b.value);
  const result = values.map(() => 0);
  for (let begin = 0; begin < ordered.length; ) {
    let end = begin + 1;
    while (end < ordered.length && ordered[end]?.value === ordered[begin]?.value) end++;
    for (const item of ordered.slice(begin, end)) result[item.i] = (begin + end - 1) / 2;
    begin = end;
  }
  return result;
}

function covariance(rows: number[][]) {
  const centered = rows.map((row) => {
    const mean = sum(row) / row.length;
    return row.map((point) => point - mean);
  });
  return centered.map((a) =>
    centered.map((b) => sum(a.map((value, i) => value * (b[i] as number))) / (a.length - 1)),
  );
}

export function computeAllocation(series: ReturnSeries[], settings: ModelSettings) {
  const count = series[0]?.returns.length ?? 0;
  const ids = series.map(({ id }) => id);
  if (
    series.length < 2 ||
    count < 12 ||
    new Set(ids).size !== ids.length ||
    series.some(
      ({ returns }) =>
        returns.length !== count || returns.some((r) => !Number.isFinite(r)) || new Set(returns).size < 2,
    )
  )
    throw new Error(
      "Allocation requires at least two distinct and varying series on at least 12 aligned periods.",
    );
  const values = series.map(({ returns }) => returns);
  const correlationCovariance = covariance(settings.correlation === "spearman" ? values.map(ranks) : values);
  const correlations = correlationCovariance.map((row, i) =>
    row.map((value, j) => {
      const denominator = Math.sqrt(
        (correlationCovariance[i]?.[i] as number) * (correlationCovariance[j]?.[j] as number),
      );
      return i === j ? 1 : Math.min(1, Math.max(-1, value / denominator));
    }),
  );
  const cov = covariance(values);
  // Shrinkage used by the optional offline reference is explicitly fixed at 10% towards the diagonal.
  if (settings.covariance === "shrinkage")
    cov.forEach((row, i) => {
      row.forEach((value, j) => {
        if (i !== j) row[j] = value * 0.9;
      });
    });
  if (cov.some((row, i) => !Number.isFinite(row[i]) || (row[i] as number) <= 1e-18))
    throw new Error("Allocation contains a zero-variance or invalid series.");
  const { merges, order, clusters } = cluster(correlations, settings.linkage, settings.min_correlation);
  const weights = ids.map(() => 1);
  const risk = (group: number[]) => {
    const scale = sum(group.map((i) => 1 / (cov[i]?.[i] as number)));
    const inverse = group.map((i) => 1 / (cov[i]?.[i] as number) / scale);
    return sum(
      group.map((i, row) =>
        sum(
          group.map(
            (j, col) => (inverse[row] as number) * (inverse[col] as number) * (cov[i]?.[j] as number),
          ),
        ),
      ),
    );
  };
  function bisect(group: number[]) {
    if (group.length <= 1) return;
    const middle = Math.floor(group.length / 2);
    const left = group.slice(0, middle),
      right = group.slice(middle);
    const riskLeft = Math.max(0, risk(left)),
      riskRight = Math.max(0, risk(right));
    const allocationLeft = riskLeft + riskRight > 0 ? riskRight / (riskLeft + riskRight) : 0.5;
    for (const i of left) weights[i] = (weights[i] as number) * allocationLeft;
    for (const i of right) weights[i] = (weights[i] as number) * (1 - allocationLeft);
    bisect(left);
    bisect(right);
  }
  bisect(order);
  return {
    ids,
    count,
    correlations,
    covariance: cov,
    merges,
    order: order.map((i) => ids[i] as string),
    clusters: clusters.map((members) => members.map((i) => ids[i] as string)),
    weights: Object.fromEntries(ids.map((id, i) => [id, weights[i] as number])),
    covariance_method: settings.covariance === "sample" ? "sample" : "fixed_10_percent_diagonal_shrinkage",
  };
}

function cluster(corr: number[][], linkage: ModelSettings["linkage"], threshold: number) {
  const active: Cluster[] = corr.map((_, i) => ({ id: i, leaves: [i] }));
  const distances = new Map<string, number>();
  const key = (a: number, b: number) => (a < b ? `${a}/${b}` : `${b}/${a}`);
  function distance(a: number, b: number) {
    return distances.get(key(a, b)) as number;
  }
  for (const a of active)
    for (const b of active.slice(a.id + 1)) {
      const d2 = (1 - (corr[a.id]?.[b.id] as number)) / 2;
      distances.set(key(a.id, b.id), linkage === "ward" ? d2 : Math.sqrt(d2));
    }
  const merges: Merge[] = [];
  const all = [...active];
  while (active.length > 1) {
    let best: [number, number] = [0, 1];
    let score = Infinity;
    for (let i = 0; i < active.length; i++)
      for (let j = i + 1; j < active.length; j++) {
        const d = distance((active[i] as Cluster).id, (active[j] as Cluster).id);
        if (d < score) {
          best = [i, j];
          score = d;
        }
      }
    const a = active[best[0]] as Cluster,
      b = active[best[1]] as Cluster;
    const merged = { id: all.length, leaves: [...a.leaves, ...b.leaves] };
    const na = a.leaves.length,
      nb = b.leaves.length;
    for (const other of active) {
      if (other === a || other === b) continue;
      const da = distance(a.id, other.id),
        db = distance(b.id, other.id),
        n = other.leaves.length;
      const d =
        linkage === "single"
          ? Math.min(da, db)
          : linkage === "complete"
            ? Math.max(da, db)
            : linkage === "average"
              ? (na * da + nb * db) / (na + nb)
              : Math.max(0, ((na + n) * da + (nb + n) * db - n * score) / (na + nb + n));
      distances.set(key(merged.id, other.id), d);
    }
    merges.push({
      left: a.id,
      right: b.id,
      distance: linkage === "ward" ? Math.sqrt(score) : score,
      size: merged.leaves.length,
    });
    all.push(merged);
    active[best[0]] = merged;
    active.splice(best[1], 1);
  }
  const cutoff = Math.sqrt((1 - threshold) / 2);
  const cut = (id: number): number[][] => {
    const merge = merges[id - corr.length];
    if (!merge || merge.distance <= cutoff) return [(all[id] as Cluster).leaves];
    return [...cut(merge.left), ...cut(merge.right)];
  };
  const root = active[0] as Cluster;
  return { merges, order: root.leaves, clusters: cut(root.id) };
}
