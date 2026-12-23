(function (global) {
  const GREEN = "#0ecb81";
  const RED = "#f6465d";
  const MUTED = "#848e9c";
  const GRID = "#1c2330";
  const BG = "#131720";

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
      },
      grid: {
        vertLines: { color: GRID },
        horzLines: { color: GRID },
      },
      rightPriceScale: { borderColor: GRID },
      timeScale: { borderColor: GRID, timeVisible: true, secondsVisible: false },
      crosshair: { mode: 0 },
    };
  }

  function create(container) {
    const L = lib();
    if (!L || !container) return null;
    const chart = L.createChart(container, baseOptions());
    return { L, chart, series: {}, mode: null, priceLine: null };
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

  function ensurePnl(state) {
    if (state.mode === "pnl" && state.series.area) return;
    clearSeries(state);
    const { L, chart } = state;
    state.series.area = chart.addSeries(L.AreaSeries, {
      lineColor: GREEN,
      topColor: "rgba(14,203,129,0.28)",
      bottomColor: "rgba(14,203,129,0.02)",
      lineWidth: 2,
      priceLineVisible: false,
    });
    state.series.candles = chart.addSeries(L.CandlestickSeries, {
      upColor: GREEN, downColor: RED, borderVisible: false,
      wickUpColor: GREEN, wickDownColor: RED,
    });
    state.series.fund = chart.addSeries(L.HistogramSeries, {
      priceFormat: { type: "price", precision: 4, minMove: 0.0001 },
      priceScaleId: "",
    }, 1);
    state.mode = "pnl";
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
      priceScaleId: "",
    }, 1);
    state.mode = "market";
  }

  function setPnl(state, payload) {
    if (!state) return;
    ensurePnl(state);
    const series = (payload?.series || []).map((p) => ({ time: p.time, value: +p.net || 0 }));
    const candles = (payload?.candles || []).map((c) => ({
      time: c.time, open: +c.open, high: +c.high, low: +c.low, close: +c.close,
    }));
    const fund = (payload?.series || []).map((p) => ({
      time: p.time,
      value: +p.funding || 0,
      color: (+p.funding || 0) >= 0 ? "rgba(14,203,129,0.7)" : "rgba(246,70,93,0.7)",
    }));
    const seriesMode = payload?.seriesMode || state.pnlSeries || "area";
    state.pnlSeries = seriesMode;
    const showArea = seriesMode === "area" || seriesMode === "both";
    const showCandles = seriesMode === "candles" || seriesMode === "both";
    state.series.area.applyOptions({ visible: showArea });
    state.series.candles.applyOptions({ visible: showCandles });
    state.series.area.setData(showArea ? series : []);
    state.series.candles.setData(showCandles ? candles : []);
    state.series.fund.setData(fund);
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
        color: "#f0b90b",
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
