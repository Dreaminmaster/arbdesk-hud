(function (global) {
  const GREEN = "#0ECB81";
  const RED = "#F6465D";
  const MUTED = "#848E9C";
  const GRID = "#1B222D";
  const BG = "#12161C";

  function lib() {
    return global.LightweightCharts;
  }

  function baseOptions() {
    return {
      autoSize: true,
      layout: {
        background: { color: BG },
        textColor: MUTED,
        fontFamily: "SF Mono, Menlo, ui-monospace, monospace",
        fontSize: 11,
        attributionLogo: false,
        panes: { separatorColor: GRID, separatorHoverColor: GRID },
      },
      grid: {
        vertLines: { color: GRID },
        horzLines: { color: GRID },
      },
      rightPriceScale: {
        borderColor: GRID,
        scaleMargins: { top: 0.08, bottom: 0.08 },
      },
      timeScale: { borderColor: GRID, timeVisible: true, secondsVisible: false },
      crosshair: { mode: 0 },
    };
  }

  function create(container) {
    const L = lib();
    if (!L || !container) return null;
    const chart = L.createChart(container, baseOptions());
    return { L, chart, series: {}, mode: null, priceLine: null, pnlSeries: "area" };
  }

  function clearSeries(state) {
    if (!state?.chart) return;
    for (const key of Object.keys(state.series)) {
      try { state.chart.removeSeries(state.series[key]); } catch {}
    }
    state.series = {};
    state.priceLine = null;
    while (state.chart.panes && state.chart.panes().length > 1) {
      try { state.chart.removePane(state.chart.panes().length - 1); } catch { break; }
    }
  }

  function baselineOptions() {
    return {
      baseValue: { type: "price", price: 0 },
      topLineColor: GREEN,
      topFillColor1: "rgba(14,203,129,0.28)",
      topFillColor2: "rgba(14,203,129,0.02)",
      bottomLineColor: RED,
      bottomFillColor1: "rgba(246,70,93,0.02)",
      bottomFillColor2: "rgba(246,70,93,0.28)",
      lineWidth: 2,
      priceLineVisible: false,
      lastValueVisible: true,
      baseLineVisible: true,
      baseLineColor: "rgba(132,142,156,0.45)",
      baseLineWidth: 1,
      priceFormat: { type: "price", precision: 4, minMove: 0.0001 },
    };
  }

  function ensurePnl(state, { withFunding = false } = {}) {
    const wantMode = withFunding ? "pnl-fund" : "pnl";
    if (state.mode === wantMode && (state.series.baseline || state.series.candles)) return;
    clearSeries(state);
    const { L, chart } = state;
    state.series.baseline = chart.addSeries(L.BaselineSeries, baselineOptions());
    state.series.candles = chart.addSeries(L.CandlestickSeries, {
      upColor: GREEN, downColor: RED, borderVisible: false,
      wickUpColor: GREEN, wickDownColor: RED,
      priceLineVisible: false,
      priceFormat: { type: "price", precision: 4, minMove: 0.0001 },
    });
    if (withFunding) {
      state.series.fund = chart.addSeries(L.HistogramSeries, {
        priceFormat: { type: "price", precision: 4, minMove: 0.0001 },
        priceScaleId: "funding",
        lastValueVisible: false,
        priceLineVisible: false,
      }, 1);
      try {
        chart.priceScale("funding", 1).applyOptions({
          scaleMargins: { top: 0.2, bottom: 0.08 },
          borderColor: GRID,
        });
      } catch {}
    }
    state.mode = wantMode;
  }

  function ensureMarket(state) {
    if (state.mode === "market" && state.series.ohlc) return;
    clearSeries(state);
    const { L, chart } = state;
    state.series.ohlc = chart.addSeries(L.CandlestickSeries, {
      upColor: GREEN, downColor: RED, borderVisible: false,
      wickUpColor: GREEN, wickDownColor: RED,
    });
    state.series.volume = chart.addSeries(L.HistogramSeries, {
      priceFormat: { type: "volume" },
      priceScaleId: "volume",
      lastValueVisible: false,
      priceLineVisible: false,
    }, 1);
    try {
      chart.priceScale("volume", 1).applyOptions({
        scaleMargins: { top: 0.15, bottom: 0 },
        borderColor: GRID,
      });
      const panes = chart.panes?.() || [];
      if (panes[1]?.setHeight) panes[1].setHeight(72);
    } catch {}
    try {
      chart.priceScale("right").applyOptions({
        scaleMargins: { top: 0.08, bottom: 0.08 },
      });
    } catch {}
    state.mode = "market";
  }

  function hasFunding(payload) {
    return (payload?.series || []).some((p) => Math.abs(+p.funding || 0) > 1e-12);
  }

  function setPnl(state, payload) {
    if (!state) return;
    ensurePnl(state, { withFunding: false });
    const series = (payload?.series || []).map((p) => ({ time: p.time, value: +p.net || 0 }));
    const candles = (payload?.candles || []).map((c) => ({
      time: c.time, open: +c.open, high: +c.high, low: +c.low, close: +c.close,
    }));
    const seriesMode = payload?.seriesMode || state.pnlSeries || "area";
    state.pnlSeries = seriesMode;
    const showArea = seriesMode === "area" || seriesMode === "both";
    const showCandles = seriesMode === "candles" || seriesMode === "both";
    state.series.baseline.applyOptions({ visible: showArea });
    state.series.candles.applyOptions({ visible: showCandles });
    state.series.baseline.setData(showArea ? series : []);
    state.series.candles.setData(showCandles ? candles : []);
    if (state.series.fund) {
      const fund = (payload?.series || []).map((p) => ({
        time: p.time,
        value: +p.funding || 0,
        color: (+p.funding || 0) >= 0 ? "rgba(14,203,129,0.7)" : "rgba(246,70,93,0.7)",
      }));
      state.series.fund.setData(fund);
    }
    if (payload?.fit) state.chart.timeScale().fitContent();
    state.lookup = new Map((payload?.series || []).map((p) => [p.time, p]));
    state.summary = payload?.summary || null;
  }

  function setMarket(state, payload, entryPrice) {
    if (!state) return;
    ensureMarket(state);
    const candles = (payload?.candles || []).map((c) => ({
      time: c.time, open: +c.open, high: +c.high, low: +c.low, close: +c.close,
    }));
    const volume = (payload?.candles || []).map((c) => ({
      time: c.time,
      value: +c.volume || 0,
      color: +c.close >= +c.open ? "rgba(14,203,129,0.55)" : "rgba(246,70,93,0.55)",
    }));
    state.series.ohlc.setData(candles);
    state.series.volume.setData(volume);
    if (state.priceLine) {
      try { state.series.ohlc.removePriceLine(state.priceLine); } catch {}
      state.priceLine = null;
    }
    if (Number.isFinite(+entryPrice) && +entryPrice > 0) {
      state.priceLine = state.series.ohlc.createPriceLine({
        price: +entryPrice,
        color: "#F0B90B",
        lineWidth: 1,
        lineStyle: 2,
        axisLabelVisible: true,
        title: "入场",
      });
    }
    if (payload?.fit) state.chart.timeScale().fitContent();
    state.market = payload || null;
  }

  function onCrosshair(state, handler) {
    if (!state?.chart) return;
    state.chart.subscribeCrosshairMove((param) => handler(param, state));
  }

  global.ArbCharts = { create, setPnl, setMarket, onCrosshair };
})(window);
