using System;
using OsEngine.Entity;

namespace OsEngine.Market.Servers.Tester
{
    // Research model for native candle position exits. Raw ticks and the depth tester
    // retain their own models. The simulated range has no observable intrabar clock.
    internal sealed class ArcConditionalHit
    {
        internal DateTime ArmedTime;
        internal DateTime Time;
        internal bool Stop;
        internal bool AtOpen;
        internal bool Ambiguous;
        internal decimal Threshold;
        internal decimal Reference;
    }

    internal static class ArcConditionalV2
    {
        internal const string Model = "osengine-causal-conditional-v2";
        internal static readonly bool Enabled =
            Environment.GetEnvironmentVariable("OSENGINE_ARC_CONDITIONAL_V2") == "1";

        internal static ArcConditionalHit Select(Position position, Trade observation, decimal step)
        {
            bool atOpen = observation.ArcOpen;
            Candle range = observation.ArcRange;
            if ((!atOpen && range == null) || step <= 0 ||
                (position.Direction != Side.Buy && position.Direction != Side.Sell)) return null;
            bool longPosition = position.Direction == Side.Buy;
            DateTime time = observation.Time;
            decimal low = atOpen ? observation.Price : range.Low;
            decimal high = atOpen ? observation.Price : range.High;
            if (low <= 0 || high < low || low % step != 0 || high % step != 0 ||
                (!atOpen && range.TimeStart != time)) return null;
            bool stop = position.StopOrderIsActive && Eligible(position.ArcStopArmed, time)
                && (longPosition ? low <= position.StopOrderRedLine : high >= position.StopOrderRedLine);
            bool profit = position.ProfitOrderIsActive && Eligible(position.ArcProfitArmed, time)
                && (longPosition ? high >= position.ProfitOrderRedLine : low <= position.ProfitOrderRedLine);
            if (!stop && !profit) return null;
            decimal threshold = stop ? position.StopOrderRedLine : position.ProfitOrderRedLine;
            // An upward crossing first reaches ceil(threshold/tick), a downward one floor.
            decimal reference = atOpen ? observation.Price
                : ((!stop && longPosition) || (stop && !longPosition)
                    ? Math.Ceiling(threshold / step) : Math.Floor(threshold / step)) * step;
            return new ArcConditionalHit {
                ArmedTime = stop ? position.ArcStopArmed : position.ArcProfitArmed,
                Time = time, Stop = stop, AtOpen = atOpen, Ambiguous = stop && profit,
                Threshold = threshold, Reference = reference
            };
        }

        private static bool Eligible(DateTime armed, DateTime observed) =>
            armed != DateTime.MinValue && armed < observed;

        internal static decimal LimitPrice(decimal requested, decimal step, Side side) =>
            (side == Side.Buy ? Math.Floor(requested / step) : Math.Ceiling(requested / step)) * step;

        internal static bool TryPrice(Order order, Candle candle, decimal step, int steps,
            out decimal reference, out decimal fill, out string phase)
        {
            reference = fill = 0;
            phase = null;
            ArcConditionalHit hit = order.ArcConditionalHit;
            if (hit == null || step <= 0 || steps < 0 || candle.TimeStart < hit.Time ||
                hit.ArmedTime >= hit.Time || !Eligible(hit.ArmedTime, candle.TimeStart)) return false;
            bool buy = order.Side == Side.Buy;
            bool limited = order.TypeOrder == OrderPriceType.Limit;
            if (!buy && order.Side != Side.Sell || !limited && order.TypeOrder != OrderPriceType.Market) return false;
            if (candle.Open <= 0 || candle.Open % step != 0 ||
                (limited && (order.Price <= 0 || order.Price % step != 0))) return false;
            if (candle.TimeStart == hit.Time)
            {
                reference = hit.Reference;
                phase = hit.AtOpen ? "Open" : "Range";
                if (reference <= 0 || reference % step != 0 || (hit.AtOpen ? reference != candle.Open :
                    reference < candle.Low || reference > candle.High)) return false;
                // OHLC cannot establish a later revisit on the activation bar.
                if (limited && (buy ? reference > order.Price : reference < order.Price)) return false;
            }
            else
            {
                // Delayed submission never replays an older observation. A resting limit
                // can use the opening price, otherwise the first eligible level on this bar.
                reference = candle.Open;
                phase = "NextOpen";
                if (limited && (buy ? reference > order.Price : reference < order.Price))
                {
                    if (buy ? candle.Low > order.Price : candle.High < order.Price) return false;
                    reference = order.Price;
                    phase = "RestingLimitTouch";
                }
            }
            fill = reference + (buy ? 1 : -1) * step * steps;
            if (limited) fill = buy ? Math.Min(fill, order.Price) : Math.Max(fill, order.Price);
            return fill > 0;
        }
    }
}
