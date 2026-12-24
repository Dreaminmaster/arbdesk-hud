(function (root) {
  "use strict";

  function finite(value, fallback = 0) {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
  }

  function deskMode(snap, meta) {
    return String(snap?.mode || meta?.cfg?.mode || "paper").toLowerCase();
  }

  function isLiveDesk(snap, meta) {
    return deskMode(snap, meta) === "live";
  }

  function quoteFreeUsd(snap, quote = "USDT") {
    let total = 0;
    for (const wallet of snap?.wallets || []) total += finite(wallet?.free?.[quote], 0);
    return total;
  }

  function liveCartridgeRows(snap) {
    return (snap?.cartridges || []).filter((cart) => String(cart?.mode || "").toLowerCase() === "live" && cart?.enabled !== false);
  }

  function extraLiveCartridgeRows(snap) {
    // Built-in funding-arb live fills stay on the v1 ledger already counted in
    // state.positions / risk.totalExposureUsd / risk.dailyPnl.
    return liveCartridgeRows(snap).filter((cart) => cart.kind !== "funding-arb" && cart.id !== "v1-funding-arb");
  }

  function cartridgePositions(cart) {
    const runtime = cart?.runtime || {};
    if (Array.isArray(runtime.positions) && runtime.positions.length) {
      return runtime.positions.filter((pos) => pos && Math.abs(finite(pos.qty, 0)) > 1e-12);
    }
    const book = runtime.book || {};
    return Object.entries(book.positions || {})
      .filter(([, pos]) => pos && Math.abs(finite(pos.qty, 0)) > 1e-12)
      .map(([symbol, pos]) => ({ symbol, ...pos, strategyId: cart.id }));
  }

  function liveCartridgeExposureUsd(snap) {
    let sum = 0;
    for (const cart of extraLiveCartridgeRows(snap)) {
      const runtime = cart.runtime || {};
      if (Number.isFinite(Number(runtime.grossUsd))) {
        sum += Math.max(0, Number(runtime.grossUsd));
        continue;
      }
      for (const pos of cartridgePositions(cart)) {
        const px = finite(pos.markPx ?? pos.avg ?? pos.avgPx, 0);
        sum += Math.abs(finite(pos.qty, 0)) * px;
      }
    }
    return sum;
  }

  function liveCartridgePnlUsd(snap) {
    let sum = 0;
    for (const cart of extraLiveCartridgeRows(snap)) {
      sum += finite(cart?.runtime?.netPnlUsd, 0);
    }
    return sum;
  }

  function liveCartridgePositionCount(snap) {
    let count = 0;
    for (const cart of extraLiveCartridgeRows(snap)) {
      const listed = cartridgePositions(cart);
      if (listed.length) count += listed.length;
      else count += Math.max(0, finite(cart?.runtime?.openPositionsCount, 0));
    }
    return count;
  }

  function paperKpis(snap) {
    const v2 = snap?.v2?.ready ? snap.v2 : (snap?.v2 || null);
    return {
      source: "paper",
      balanceUsd: v2?.blended?.equity ?? quoteFreeUsd(snap),
      exposureUsd: v2?.blended?.grossUsd ?? snap?.risk?.totalExposureUsd ?? 0,
      pnlUsd: v2?.blended?.pnlUsd ?? snap?.risk?.dailyPnl ?? 0,
      positionsCount: (v2?.openPositions || snap?.positions || []).length,
      routesCount: v2?.pairs ? Object.keys(v2.pairs || {}).length : (snap?.routeCount || 0),
    };
  }

  function liveKpis(snap, meta) {
    const quote = meta?.cfg?.quote || "USDT";
    const v1Positions = snap?.positions || [];
    const v1Exposure = finite(snap?.risk?.totalExposureUsd, 0);
    const v1Pnl = snap?.risk?.dailyPnl;
    const cartridgePnl = liveCartridgePnlUsd(snap);
    return {
      source: "live",
      balanceUsd: quoteFreeUsd(snap, quote),
      exposureUsd: v1Exposure + liveCartridgeExposureUsd(snap),
      pnlUsd: (Number.isFinite(Number(v1Pnl)) ? Number(v1Pnl) : 0) + cartridgePnl,
      positionsCount: v1Positions.length + liveCartridgePositionCount(snap),
      routesCount: snap?.routeCount || 0,
    };
  }

  function deskKpis(snap, meta) {
    if (!snap) {
      return { source: "none", balanceUsd: null, exposureUsd: null, pnlUsd: null, positionsCount: 0, routesCount: 0 };
    }
    return isLiveDesk(snap, meta) ? liveKpis(snap, meta) : paperKpis(snap);
  }

  function v1PositionRows(snap) {
    return (snap?.positions || []).map((p) => ({ kind: "v1", position: p }));
  }

  function paperPositionRows(snap) {
    if (snap?.v2?.ready) {
      return (snap.v2.openPositions || []).map((p) => ({ kind: "v2", position: p }));
    }
    return v1PositionRows(snap);
  }

  function livePositionRows(snap) {
    const rows = v1PositionRows(snap);
    const seen = new Set(rows.map((row) => String(row.position?.id || "")));
    for (const cart of extraLiveCartridgeRows(snap)) {
      for (const pos of cartridgePositions(cart)) {
        const id = `${cart.id}:${pos.symbol || pos.instId || ""}`;
        if (seen.has(id)) continue;
        seen.add(id);
        rows.push({
          kind: "cartridge",
          cartridge: cart,
          position: pos,
        });
      }
    }
    return rows;
  }

  function deskPositionRows(snap, meta) {
    if (!snap) return [];
    return isLiveDesk(snap, meta) ? livePositionRows(snap) : paperPositionRows(snap);
  }

  function pairOf(symbol) {
    const raw = String(symbol || "").toUpperCase();
    if (!raw) return "";
    const spot = raw.split(":")[0].replace(/-SWAP$/, "");
    if (spot.includes("/")) return spot;
    if (spot.includes("-")) return spot.replace("-", "/");
    return `${spot}/USDT`;
  }

  function fundingSignalRows(signals) {
    return (Array.isArray(signals) ? signals : []).map((row) => ({
      symbol: pairOf(row.route || row.symbol || row.pair || "") || row.route || row.symbol || "—",
      qty: row.qty,
      type: row.type || row.kind || "funding",
    }));
  }

  function statArbSignalRows(signals) {
    return (Array.isArray(signals) ? signals : []).map((row) => ({
      pair: row.pair || row.key || row.symbol || "—",
      z: row.z,
      dir: row.dir,
      beta: row.beta,
    }));
  }

  function trendSignalRows(signals) {
    return (Array.isArray(signals) ? signals : []).map((row) => ({
      symbol: pairOf(row.symbol || "") || row.symbol || "—",
      breakout: row.breakout || "inside",
      close: row.close,
      stopTriggerPx: row.stopTriggerPx,
    }));
  }

  const SIGNAL_HEADERS = {
    "funding-arb": ["标的", "数量", "类型"],
    "stat-arb": ["交易对", "Z-Score", "方向", "Beta"],
    "trend-1d": ["标的", "形态", "现价", "止损"],
    custom: ["标的", "数量", "类型"],
  };

  function cartridgeSignalTable(cartridge) {
    const kind = cartridge?.kind || "custom";
    const signals = cartridge?.runtime?.signals;
    if (kind === "funding-arb") {
      return { headers: SIGNAL_HEADERS["funding-arb"], rows: fundingSignalRows(signals).map((row) => [row.symbol, row.qty, row.type]) };
    }
    if (kind === "stat-arb") {
      return { headers: SIGNAL_HEADERS["stat-arb"], rows: statArbSignalRows(signals).map((row) => [row.pair, row.z, row.dir, row.beta]) };
    }
    if (kind === "trend-1d") {
      return { headers: SIGNAL_HEADERS["trend-1d"], rows: trendSignalRows(signals).map((row) => [row.symbol, row.breakout, row.close, row.stopTriggerPx]) };
    }
    const list = Array.isArray(signals) ? signals : [];
    return {
      headers: SIGNAL_HEADERS.custom,
      rows: list.map((row) => [
        pairOf(row.symbol || row.route || row.pair || "") || row.symbol || row.route || "—",
        row.qty ?? row.targetContracts ?? "—",
        row.type || row.reason || "—",
      ]),
    };
  }

  const api = {
    deskMode,
    isLiveDesk,
    quoteFreeUsd,
    deskKpis,
    deskPositionRows,
    livePositionRows,
    cartridgeSignalTable,
    fundingSignalRows,
    SIGNAL_HEADERS,
  };

  root.ArbDeskDeskMetrics = api;
  if (typeof module === "object" && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
