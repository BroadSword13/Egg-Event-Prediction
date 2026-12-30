# Ultra frequency comparison — December 30, 2026

This prospective study tests one change: less frequency blending for Ultra.
The public model stays at its existing 50/50 blend. The original study in
`shadow.json` continues under its original ID and frozen implementation.

| Setting | Baseline | Candidate |
|---|---|---|
| Non-Ultra weights | 50% gap / 50% frequency | Same |
| Ultra weights | 50% gap / 50% frequency | 75% gap / 25% frequency |
| Frequency window | Prior 180 days | Same |
| Minimums, cadence, conflicts | Existing rules | Same |

Both use exact one-day calculations to avoid Monte Carlo noise. The baseline
reproduces the 50/50 main-tier approach adopted in v0.7. Changing Ultra weights
can also change Non-Ultra marginal probabilities because same-family events
cannot occur together, so both tiers must be reviewed.

The December 29 review found that stronger old-model Ultra favorites sometimes
won in the recent month, while the 50/50 blend reduced their probabilities.
That motivates this test; it does not establish that 25% is better. The same
review identified several underpredicted Ultra Boost Time events. This study
does not simultaneously tune that event, add floors, shorten the history
window, or smooth gaps, which would prevent us from identifying the effect of
the one change. Those remain possible later experiments.

## Collection and review

- Study ID: `ultra-frequency-25-v2`.
- Output: `data/shared/shadow-ultra-v2.json`.
- Exact input snapshots: `data/shared/shadow-ultra-v2-inputs/DATE.json.gz`.
- Frozen code: `scripts/research/frozen-ultra-v2`.
- Capture only tomorrow, with complete settled input history and more than
  fifteen minutes remaining before release, checked again after calculation.
- No retrospective predictions. The first eligible forecast for a date stays
  frozen. Later settled outcome corrections can regrade both sides.
- Exclude July 14 and October 17, 2026. Preserve raw history. Fixed Non-Ultra
  days and certain Ultra off-days do not inflate the main score.
- Optional Non-Ultra capacity is not part of the paired main-tier score. Its
  old frozen gap treatment is retained for audit consistency, as in study v1;
  this study is not a new capacity model comparison.
- Review after at least **28 days, 30 scored Ultra outcomes, and 20 scored
  Non-Ultra outcomes**. The archive stays in collecting status until all three
  thresholds are met. At the normal cadence this is likely longer than four
  weeks, especially if there are missing captures.

Use the same normalized Brier score as the original comparison, matched by
date and tier. Consider promotion only if Ultra and overall probability scores
improve, Non-Ultra does not lose more than one point, and a paired-date
uncertainty assessment supports the improvement. Inspect top-pick/top-three
results and forecast coverage too. These are review gates, not an automatic
promotion rule or proof of probability calibration. If the sample is ambiguous,
keep collecting without tuning the candidate on these outcomes.

The implementation and review thresholds are hashed. Do not edit the frozen
files or mix changed parameters into this study after forecasts are saved.
Further experiments need their own ID, archive, and frozen implementation.
