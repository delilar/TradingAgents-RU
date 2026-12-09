# ARC-6 TEST_ONLY calibration design D1

Frozen 2026-12-09 before simulation. Baseline code commit `5b324f5f846f7cebfcf93b9833fa69574551f971`. ADR-0016 direction D extends FINAL-5. Output is a conditional experiment on the existing decision function. The study uses no market observations, archive, holdout reservation, engine, paid provider or admission service.

## Fixed sampling plan

Run campaigns 0..199 in each row, 256 observations, per-observation zero cash benchmark, 252 synthetic sessions/year. Replay the existing SHA-256 counter uniform process, U on (-0.01,0.01), with SHA-256 of `arc6-d1/<family>/<campaign>/<role>` as domain-separated seed. Roles are evaluation, walk-forward and neighbours. Independent indexed columns supply trial draws. For a grid select the greatest sample per-period Sharpe on the evaluation panel itself. This deliberately tests same-panel winner selection. The four sequential 64-observation walk-forward blocks and three prescribed neighbourhood perturbations use independent confirmation streams, never re-enter selection. Neighbour paths have the winner's drift, except in the fragile-neighbour row. Calculate all dollar profits from one round trip per synthetic session at the preceding equity. Base return is after modeled costs. Calculate net wealth and drawdown from the return path. Commission and slippage independently reduce every return by the fixed amounts below. Treat the resulting stress outputs and non-statistical linkage flags solely as in-memory stand-ins for a fully evidenced policy invocation.

| Row                     | Family     | Width | Evaluation model                                                                                     |
| ----------------------- | ---------- | ----: | ---------------------------------------------------------------------------------------------------- |
| null-iid                | null1      |     1 | zero drift                                                                                           |
| null-grid               | grid       |     8 | independent columns, zero drift                                                                      |
| edge-moderate           | edge       |     1 | +0.00065 per observation                                                                             |
| edge-strong             | edge       |     1 | +0.0015 per observation                                                                              |
| edge-grid               | grid       |     8 | first column +0.0015, others +0.00065                                                                |
| null-correlated-grid    | correlated |     8 | zero drift, sqrt(.75) common shock plus sqrt(.25) independent shock                                  |
| edge-ar                 | ar         |     1 | +0.0015 plus AR(1) noise, phi=.65, scaled innovations sqrt(1-phi²); discard 128 initial observations |
| regime-reversal         | regime     |     1 | first half +0.002, second half -0.002                                                                |
| edge-high-cost          | edge       |     1 | paired strong path, commission surcharge 0.002 rather than 0.00010                                   |
| edge-fragile-neighbours | edge       |     1 | paired strong path, three prescribed neighbours all drift -0.0015                                    |

Use slippage surcharge 0.00020 in all rows. Positive-control truth is the three sustainable IID edge rows (moderate, strong and grid). the AR row has positive drift but unsupported sampling assumptions. Cost-fragile and parameter-fragile rows have a positive base drift but deliberately violate robustness conditions. Report those policy rejections separately. For regime reversal, unconditional arithmetic drift averages zero across the two halves; a common stationary mean is inapplicable.

## Policy and endpoints

Reuse the existing ARC-6 test criteria: min 50 closed trades, 20% max drawdown, PF 1.2, annual Sharpe 0.5, net/excess return >=0, PSR and DSR >=.95, min 128 observations, stationary bootstrap mean lower bound >=0, mean block 4, 100 resamples, seed 123, walk-forward and positive neighbours each >=.6. For all eight-column rows require CSCV PBO <=.2 using four blocks (six splits). Single-column PBO is inapplicable. Use sample variance of trial Sharpes and the known width only for independent simulation columns. Unknown effective multiplicity on the correlated grid withholds DSR; AR and regime rows withhold IID assumptions for both PSR and DSR. Input evidence version 4, TEST_ONLY throughout.

Report all five status counts for every row. False ACCEPT = ACCEPT/null campaigns; false rejection = REJECT/sustainable IID edge campaigns. Separately report all non-ACCEPTs on a positive edge and abstention counts. Report two-sided Wilson 95% intervals per row (no pooling paired rows), selected-column counts in grids, mean sample inter-trial correlation, method applicability, mean bootstrap lower bound and stationary mean coverage. Show disjoint-half means and concrete triggered cost/parameter reasons for paired controls. Rates and bootstrap coverage are descriptive. Predeclared smoke gates: each eligible null row Wilson upper <=.10, strong edge acceptance >=.50, protected rows never ACCEPT, zero eligible certificates anywhere, cost and neighbour stresses cannot increase acceptance relative to the same strong paths. Do not tune criteria, costs, seeds or sample size on outcomes. Record failures.

## Method references

Per-observation Sharpe, skewness and non-excess kurtosis enter PSR. Selection adjustment uses the expected maximum null Sharpe and an evidenced number of independent trials. Sample inter-trial correlation is descriptive. [PSR](https://www.davidhbailey.com/dhbpapers/sharpe-frontier.pdf), [DSR](https://www.davidhbailey.com/dhbpapers/deflated-sharpe.pdf).

CSCV measures the out-of-sample rank of the training winner across symmetric block splits. Dependence affects Sharpe inference and annualization. Geometrically restarting circular blocks preserve short-range stationary dependence under suitable conditions. [CSCV/PBO](https://www.davidhbailey.com/dhbpapers/backtest-prob.pdf), [Lo](https://alo.mit.edu/research-page/the-statistics-of-sharpe-ratios/), [Politis and Romano](https://users.ssc.wisc.edu/~bhansen/718/Politis%20Romano.pdf).
