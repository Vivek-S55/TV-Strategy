/**
 * LIVE WATERFALL TRADING ENGINE
 * Synchronizes incoming 3-minute bars across NIFTY Spot, CE Option, and PE Option,
 * and executes universal confluence strategy rules in real time.
 */

const fs = require('fs');
const path = require('path');
const rules = require('./confluence-rules');
const { telegramNotifier } = require('./telegram-notifier');

const DATA_DIR = path.join(__dirname, '..', 'data');
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

class LiveWaterfallEngine {
  constructor(options = {}) {
    this.options = rules.normalizeOptions(options);
    this.broadcastFn = null; // Injected WebSocket broadcast function
    this.onPostMarketCloseFn = null; // Post-market auto-sync callback (at 15:27+ bar)
    this.resetSession(false); // initialize memory without wiping disk
    this.loadSessionFromDisk(); // hydrate existing session from disk if available
  }

  loadSessionFromDisk(targetDayKey = null) {
    const today = new Date();
    let dayKey = targetDayKey || today.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }); // YYYY-MM-DD
    let filePath = path.join(DATA_DIR, `live_session_${dayKey}.json`);

    // If session file doesn't exist yet, fallback to latest session
    if (!fs.existsSync(filePath) && !targetDayKey) {
      const files = fs.readdirSync(DATA_DIR).filter(f => f.startsWith('live_session_') && f.endsWith('.json')).sort();
      if (files.length > 0) {
        filePath = path.join(DATA_DIR, files[files.length - 1]);
        const match = files[files.length - 1].match(/live_session_(.+)\.json/);
        if (match) dayKey = match[1];
      }
    }

    if (fs.existsSync(filePath)) {
      try {
        const raw = fs.readFileSync(filePath, 'utf8');
        const diskData = JSON.parse(raw);
        if (this.hydrateFromSnapshot(diskData)) {
          console.log(`📂 Hydrated active session from disk (${filePath}): ${this.session.syncedBars.length} synced bars, ${this.session.state.executedTrades.length} trades, ${this.session.state.skippedTrades.length} skips.`);
          return true;
        }
      } catch (e) {
        console.warn('⚠️ Could not hydrate session from disk:', e.message);
      }
    }
    return false;
  }

  /**
   * Hydrates in-memory session & rules-engine state from a serialized snapshot object
   * (used both on boot from disk and when restoring mid-day state across restarts).
   */
  hydrateFromSnapshot(diskData) {
    if (!diskData || !diskData.dayKey) return false;
    this.resetSession(false);
    this.session.dayKey = diskData.dayKey;
    if (diskData.dayLabel) this.session.dayLabel = diskData.dayLabel;
    if (diskData.currentCEFile) this.session.currentCEFile = diskData.currentCEFile;
    if (diskData.currentPEFile) this.session.currentPEFile = diskData.currentPEFile;
    if (diskData.lastSpotPrice !== undefined) this.session.lastSpotPrice = diskData.lastSpotPrice;
    if (diskData.lastCEPrice !== undefined) this.session.lastCEPrice = diskData.lastCEPrice;
    if (diskData.lastPEPrice !== undefined) this.session.lastPEPrice = diskData.lastPEPrice;

    this.session.syncedBars = Array.isArray(diskData.syncedBars) ? diskData.syncedBars : [];
    this.session.state.executedTrades = Array.isArray(diskData.executedTrades) ? diskData.executedTrades : [];
    this.session.state.skippedTrades = Array.isArray(diskData.skippedTrades) ? diskData.skippedTrades : [];
    this.session.state.activeTrade = diskData.activeTrade || null;

    const p = diskData.pending || {};
    this.session.state.pendingRetracement = p.retracement || null;
    this.session.state.pendingHammerBreak = p.hammer || null;
    this.session.state.pendingCEBounce = p.ceBounce || null;
    this.session.state.pendingCPRReversal = p.cprReversal || null;
    this.session.state.pendingCPRR1Breakout = p.cprR1Breakout || null;
    this.session.state.pendingRMIReclaim = p.rmiReclaim || null;
    this.session.state.pendingRMIBounce = p.rmiBounce || null;
    this.session.state.pendingCandleBAlignment = p.candleBAlignment || null;
    this.session.state.pendingSellZoneBreakout = p.sellZoneBreakout || null;
    this.session.state.pendingCELineBreakout = p.ceLineBreakout || null;

    const ss = diskData.strategyState || {};
    const z = diskData.zones || {};
    this.session.state.buyZones = ss.buyZones || z.buyZones || { CE: null, PE: null };
    this.session.state.sellZones = ss.sellZones || z.sellZones || { CE: null, PE: null };
    this.session.state.justExitedReason = ss.justExitedReason ?? null;
    this.session.state.justExitedSide = ss.justExitedSide ?? null;
    this.session.state.justExitedNetPnL = ss.justExitedNetPnL ?? null;
    this.session.state.dailyConsecutiveLosses = ss.dailyConsecutiveLosses ?? 0;
    this.session.state.dailyLosses = ss.dailyLosses ?? 0;
    this.session.state.dayHigh = ss.dayHigh ?? null;
    this.session.state.dayLow = ss.dayLow ?? null;
    this.session.state.lastCETouchIndex = ss.lastCETouchIndex || { CE: -999, PE: -999 };
    this.session.state.last200EMAReject = ss.last200EMAReject || null;
    this.session._alertedWatchKeys = new Set(Array.isArray(diskData.alertedWatchKeys) ? diskData.alertedWatchKeys : []);
    this.session.dailyProfitMilestones = diskData.dailyProfitMilestones || {
      pts100: { reached: false, emitted: false, time: null, points: null, closedPoints: null, openPoints: null, netPnL: null },
      pts150: { reached: false, emitted: false, time: null, points: null, closedPoints: null, openPoints: null, netPnL: null }
    };

    if (diskData.cockpit) {
      this.session.cockpit = diskData.cockpit;
    }
    if (this.session.syncedBars.length > 0) {
      this.session.syncedBars.forEach(b => {
        if (b.time && !this.session.times.includes(b.time)) {
          this.session.times.push(b.time);
        }
        if (b.spot) {
          const spotBar = b.spot.timeOnly ? b.spot : { ...b.spot, timeOnly: b.time };
          this.session.niftyMap.set(b.time, spotBar);
          this.session.niftyHistory.push(spotBar);
          this.session.lastSpotPrice = spotBar.close;
        }
        if (b.ce) {
          const ceBar = b.ce.timeOnly ? b.ce : { ...b.ce, timeOnly: b.time };
          this.session.ceMap.set(b.time, ceBar);
          this.session.ceHistory.push(ceBar);
          this.session.lastCEPrice = ceBar.close;
          if (ceBar.symbol) this.session.currentCEFile = ceBar.symbol;
        }
        if (b.pe) {
          const peBar = b.pe.timeOnly ? b.pe : { ...b.pe, timeOnly: b.time };
          this.session.peMap.set(b.time, peBar);
          this.session.peHistory.push(peBar);
          this.session.lastPEPrice = peBar.close;
          if (peBar.symbol) this.session.currentPEFile = peBar.symbol;
        }
      });
      this.session.times.sort();
    }
    return true;
  }

  setBroadcaster(fn) {
    this.broadcastFn = fn;
  }

  setPostMarketCloseHandler(fn) {
    this.onPostMarketCloseFn = fn;
  }

  saveRawAlert(rawPayload) {
    try {
      const dayKey = this.session?.dayKey || new Date().toLocaleDateString('en-CA');
      const filePath = path.join(DATA_DIR, `live_webhooks_${dayKey}.jsonl`);
      const line = JSON.stringify({ ts: new Date().toISOString(), payload: rawPayload }) + '\n';
      fs.appendFileSync(filePath, line);
    } catch (e) {
      console.warn('⚠️ Could not persist webhook alert to disk:', e.message);
    }
  }

  saveSessionSnapshot() {
    try {
      const dayKey = this.session?.dayKey || new Date().toLocaleDateString('en-CA');
      const filePath = path.join(DATA_DIR, `live_session_${dayKey}.json`);
      fs.writeFileSync(filePath, JSON.stringify(this.getFullState(), null, 2));
    } catch (e) {
      console.warn('⚠️ Could not save session snapshot to disk:', e.message);
    }
  }

  emit(type, data) {
    if (typeof this.broadcastFn === 'function') {
      try {
        this.broadcastFn(type, data);
      } catch (e) {
        console.error('Broadcast error:', e.message);
      }
    }
  }

  /**
   * Evaluates active trade profit against runner milestones (+25, +30, +50 pts)
   * and emits real-time WebSocket notifications once per milestone.
   */
  checkAndEmitMilestones(activeTrade, ltp, high, timeOnly) {
    if (!activeTrade) return;
    activeTrade.milestones = activeTrade.milestones || {
      pts25: { reached: false, time: null, price: null },
      pts30: { reached: false, time: null, price: null },
      pts50: { reached: false, time: null, price: null }
    };

    const effectiveHigh = Math.max(ltp || 0, high || ltp || 0);
    const ptsRun = Math.round((effectiveHigh - activeTrade.entryPrice) * 100) / 100;
    const lotSize = activeTrade.lotSize || this.options.lotSize || 75;

    const milestones = [
      { key: 'pts25', target: 25.0, label: '+25 Points', level: 1 },
      { key: 'pts30', target: 30.0, label: '+30 Points', level: 2 },
      { key: 'pts50', target: 50.0, label: '+50 Points', level: 3 }
    ];

    for (const m of milestones) {
      if (ptsRun >= m.target && !activeTrade.milestones[m.key]?.emitted) {
        activeTrade.milestones[m.key] = {
          reached: true,
          emitted: true,
          time: timeOnly,
          price: effectiveHigh,
          points: ptsRun
        };

        const grossPnl = Math.round(ptsRun * lotSize * 100) / 100;
        console.log(`\n🎉 [MILESTONE REACHED] ${activeTrade.side} ${activeTrade.strike} reached ${m.label} (+${ptsRun.toFixed(2)} pts | +₹${grossPnl.toFixed(2)}) @ ${timeOnly} IST`);

        this.emit('WATERFALL_MILESTONE_REACHED', {
          milestone: m.target,
          level: m.level,
          label: m.label,
          strike: activeTrade.strike,
          side: activeTrade.side,
          entryPrice: activeTrade.entryPrice,
          currentPrice: effectiveHigh,
          ltp: ltp,
          pointsRun: ptsRun,
          pnl: grossPnl,
          lotSize: lotSize,
          time: timeOnly,
          milestones: activeTrade.milestones
        });

        telegramNotifier.sendMilestone({
          ...m,
          points: ptsRun,
          ltp: effectiveHigh,
          grossPnL: grossPnl,
          strike: activeTrade.strike,
          side: activeTrade.side
        }).catch(e => console.warn('Telegram milestone err:', e.message));
      }
    }
  }

  /**
   * Checks overall profit for the day in points (closed grossPoints + live open unrealized points)
   * and triggers one-time celebratory Hurray alerts at +100 and +150 points in Live UI & Telegram.
   */
  checkAndEmitDailyMilestones(timeOnly, activeLtp = null) {
    if (!this.session || !this.session.state) return;
    this.session.dailyProfitMilestones = this.session.dailyProfitMilestones || {
      pts100: { reached: false, emitted: false, time: null, points: null, closedPoints: null, openPoints: null, netPnL: null },
      pts150: { reached: false, emitted: false, time: null, points: null, closedPoints: null, openPoints: null, netPnL: null }
    };

    const executed = this.session.state.executedTrades || [];
    const closedPoints = Math.round(executed.reduce((acc, t) => acc + (t.grossPoints || 0), 0) * 100) / 100;
    const closedNetPnL = Math.round(executed.reduce((acc, t) => acc + (t.netPnL || 0), 0) * 100) / 100;

    let openPoints = 0;
    let openNetPnL = 0;
    const active = this.session.state.activeTrade;
    if (active) {
      const fallbackPrice = active.lastPrice ?? (active.side === 'CE' ? this.session.lastCEPrice : this.session.lastPEPrice) ?? active.entryPrice;
      const curLtp = activeLtp != null ? activeLtp : fallbackPrice;
      const lotSize = active.lotSize || this.options.lotSize || 75;
      const comm = (this.options.commission || 20) * 2;
      openPoints = Math.round((curLtp - active.entryPrice) * 100) / 100;
      openNetPnL = Math.round(((openPoints * lotSize) - comm) * 100) / 100;
    }

    const totalPoints = Math.round((closedPoints + openPoints) * 100) / 100;
    const totalNetPnL = Math.round((closedNetPnL + openNetPnL) * 100) / 100;
    const timeStr = timeOnly || this.session.cockpit?.lastSyncTime || new Date().toLocaleTimeString('en-US', { hour12: false, timeZone: 'Asia/Kolkata' }).substring(0, 5);

    const targets = [
      { key: 'pts100', target: 100.0, label: '+100 Points' },
      { key: 'pts150', target: 150.0, label: '+150 Points' }
    ];

    for (const m of targets) {
      if (totalPoints >= m.target && !this.session.dailyProfitMilestones[m.key]?.emitted) {
        this.session.dailyProfitMilestones[m.key] = {
          reached: true,
          emitted: true,
          time: timeStr,
          points: totalPoints,
          closedPoints,
          openPoints,
          netPnL: totalNetPnL,
          activeStrike: active ? active.strike : null,
          activeSide: active ? active.side : null
        };

        console.log(`\n🥳🎊 [HURRAY! DAILY ${m.target} PTS REACHED] Overall day profit hit +${totalPoints.toFixed(2)} pts (Closed: ${closedPoints >= 0 ? '+' : ''}${closedPoints.toFixed(2)}, Open: ${openPoints >= 0 ? '+' : ''}${openPoints.toFixed(2)}) @ ${timeStr} IST`);

        const payload = {
          milestone: m.target,
          label: m.label,
          totalPoints,
          closedPoints,
          openPoints,
          netPnL: totalNetPnL,
          tradeCount: executed.length,
          activeStrike: active ? active.strike : null,
          activeSide: active ? active.side : null,
          time: timeStr,
          dayLabel: this.session.dayLabel,
          dailyProfitMilestones: this.session.dailyProfitMilestones
        };

        this.emit('WATERFALL_DAILY_MILESTONE', payload);
        telegramNotifier.sendDailyProfitMilestone(payload).catch(e => console.warn('Telegram daily milestone err:', e.message));
      }
    }
  }

  resetSession(saveToDisk = true) {
    const today = new Date();
    const dayKey = today.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }); // YYYY-MM-DD
    const dayLabel = today.toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric', timeZone: 'Asia/Kolkata' });

    this.session = {
      dayKey,
      dayLabel,
      startedAt: new Date().toISOString(),
      currentCEFile: 'NIFTY_CE',
      currentPEFile: 'NIFTY_PE',
      lastCEPrice: null,
      lastPEPrice: null,
      lastSpotPrice: null,
      times: [],
      niftyHistory: [],
      ceHistory: [],
      peHistory: [],
      ceMap: new Map(),
      peMap: new Map(),
      niftyMap: new Map(),
      syncedBars: [], // Chronological 3m bar evaluation records
      // 3-chart live status for Cockpit UI
      cockpit: {
        lastSyncTime: null,
        spot: null,
        ce: null,
        pe: null,
      },
      _alertedWatchKeys: new Set(),
      dailyProfitMilestones: {
        pts100: { reached: false, emitted: false, time: null, points: null, closedPoints: null, openPoints: null, netPnL: null },
        pts150: { reached: false, emitted: false, time: null, points: null, closedPoints: null, openPoints: null, netPnL: null }
      },
      // Strategy State (consumed by confluence-rules.js)
      state: {
        executedTrades: [],
        skippedTrades: [],
        activeTrade: null,
        buyZones: { CE: null, PE: null },
        sellZones: { CE: null, PE: null },
        pendingRetracement: null,
        pendingRMIBounce: null,
        pendingHammerBreak: null,
        pendingCEBounce: null,
        pendingCPRReversal: null,
        pendingCPRR1Breakout: null,
        pendingRMIReclaim: null,
        pendingCandleBAlignment: null,
        pendingSellZoneBreakout: null,
        pendingCELineBreakout: null,
        justExitedReason: null,
        justExitedSide: null,
        justExitedNetPnL: null,
        dailyConsecutiveLosses: 0,
        dailyLosses: 0,
        dayHigh: null,
        dayLow: null,
        lastCETouchIndex: { CE: -999, PE: -999 },
        last200EMAReject: null,
      }
    };

    // Pending incoming buffer keyed by timeOnly (e.g. "09:21")
    this.syncBuffer = new Map();
    this.syncTimers = new Map();

    if (saveToDisk) {
      this.saveSessionSnapshot();
    }

    console.log(`\n🔄 Live Waterfall Session reset for ${dayLabel} (${dayKey})`);
  }

  /**
   * Helper: Parse timestamp into HH:MM (IST) and YYYY-MM-DD
   */
  parseTimestamp(rawTime) {
    let d;
    if (!rawTime) {
      d = new Date();
    } else if (typeof rawTime === 'number') {
      d = new Date(rawTime);
    } else if (typeof rawTime === 'string') {
      const num = Number(rawTime);
      if (!isNaN(num) && rawTime.trim().length >= 10) {
        d = new Date(num);
      } else {
        d = new Date(rawTime);
      }
    }

    if (isNaN(d.getTime())) d = new Date();

    // Convert to IST
    const istStr = d.toLocaleTimeString('en-GB', { timeZone: 'Asia/Kolkata', hour12: false });
    const timeOnly = istStr.slice(0, 5); // "HH:MM"
    const dayKey = d.toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });

    return { timeOnly, dayKey, isoTime: d.toISOString(), rawMs: d.getTime() };
  }

  /**
   * Normalize an incoming webhook alert into a clean Candle Bar object
   */
  normalizeAlert(payload) {
    let role = (payload.chartRole || '').toUpperCase().trim();
    const symbol = (payload.symbol || payload.ticker || '').trim();

    // Auto-detect & auto-correct role from symbol
    const symUpper = symbol.toUpperCase();
    if (symUpper.includes('CE') || symUpper.includes('CALL') || /C\d+/.test(symUpper)) {
      role = 'CE';
    } else if (symUpper.includes('PE') || symUpper.includes('PUT') || /P\d+/.test(symUpper)) {
      role = 'PE';
    } else if (symUpper.includes('NIFTY') && !symUpper.includes('C') && !symUpper.includes('P')) {
      role = 'SPOT';
    } else if (!role) {
      role = 'SPOT';
    }

    const { timeOnly, dayKey, isoTime, rawMs } = this.parseTimestamp(payload.time || payload.timestamp);

    const bar = {
      time: isoTime,
      day: dayKey,
      timeOnly: timeOnly,
      _barOpenMs: (payload.time || payload.timestamp) ? rawMs : null,
      _receivedAtMs: Date.now(),
      symbol: symbol || (role === 'SPOT' ? 'NIFTY 50' : `NIFTY ${role}`),
      chartRole: role,
      open: parseFloat(payload.open) || 0,
      high: parseFloat(payload.high) || 0,
      low: parseFloat(payload.low) || 0,
      close: parseFloat(payload.close || payload.price) || 0,
      ema9: parseFloat(payload.ema9) || null,
      ema20: parseFloat(payload.ema20) || null,
      ema200: parseFloat(payload.ema200) || null,
      vwap: parseFloat(payload.vwap) || null,
      pp: parseFloat(payload.pp) || null,
      r1: parseFloat(payload.r1) || null,
      s1: parseFloat(payload.s1) || null,
      r2: parseFloat(payload.r2) || null,
      s2: parseFloat(payload.s2) || null,
      r3: parseFloat(payload.r3) || null,
      s3: parseFloat(payload.s3) || null,
      cr: parseFloat(payload.cr) || null,
      cs: parseFloat(payload.cs) || null,
      longStop: parseFloat(payload.longStop) || null,
      shortStop: parseFloat(payload.shortStop) || null,
      rmiCenter: parseFloat(payload.rmiCenter) || null,
      longSignal: parseInt(payload.longSignal, 10) || 0,
      shortSignal: parseInt(payload.shortSignal, 10) || 0,
      emaBuyHM: parseInt(payload.emaBuyHM, 10) || 0,
      emaSellHM: parseInt(payload.emaSellHM, 10) || 0,
      rsi: parseFloat(payload.rsi) || null,
      volStrength: parseFloat(payload.volStrength) || null,
      priceStrength: parseFloat(payload.priceStrength) || null,
      receivedAt: new Date().toISOString()
    };

    return bar;
  }

  /**
   * Main entry point when a TradingView webhook arrives.
   * Buffers alerts across the 3 charts and executes synchronously when all 3 arrive.
   */
  handleIncomingAlert(rawPayload) {
    const bar = this.normalizeAlert(rawPayload);
    const { timeOnly, chartRole, day } = bar;

    // Auto-rollover to new day if incoming alert is for a new date
    if (day && this.session.dayKey && day !== this.session.dayKey) {
      console.log(`🌅 New trading day detected (${day} vs current ${this.session.dayKey})! Resetting live session.`);
      this.resetSession(false);
      this.session.dayKey = day;
      const dObj = new Date(day + 'T12:00:00+05:30');
      this.session.dayLabel = dObj.toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric', timeZone: 'Asia/Kolkata' });
    }

    this.saveRawAlert(rawPayload);
    console.log(`📥 [${chartRole}] alert received for ${timeOnly} IST @ ₹${bar.close.toFixed(2)} (${bar.symbol})`);

    // Track latest prices immediately for UI display
    if (chartRole === 'SPOT') {
      this.session.lastSpotPrice = bar.close;
      this.session.cockpit.spot = bar;
    } else if (chartRole === 'CE') {
      this.session.lastCEPrice = bar.close;
      this.session.currentCEFile = bar.symbol;
      this.session.cockpit.ce = bar;
    } else if (chartRole === 'PE') {
      this.session.lastPEPrice = bar.close;
      this.session.currentPEFile = bar.symbol;
      this.session.cockpit.pe = bar;
    }

    // Emit live tick update to UI immediately
    this.emit('LIVE_TICK', {
      chartRole,
      bar,
      cockpit: this.session.cockpit
    });

    // If active trade is running and tick matches active side, evaluate milestone targets in real-time
    const active = this.session.state.activeTrade;
    if (active && (chartRole === active.side || (active.file && bar.symbol && bar.symbol.includes(active.side)))) {
      this.checkAndEmitMilestones(active, bar.close, bar.high || bar.close, timeOnly);
      this.checkAndEmitDailyMilestones(timeOnly, bar.close);
    }

    // Add to sync buffer for this 3-min candle and track capture timings
    const arrivedMs = bar._receivedAtMs || Date.now();
    if (!this.syncBuffer.has(timeOnly)) {
      this.syncBuffer.set(timeOnly, {
        _firstLegMs: arrivedMs,
        _lastLegMs: arrivedMs,
        _legArrivedMs: {},
        _barOpenMs: bar._barOpenMs || null
      });
    }
    const bucket = this.syncBuffer.get(timeOnly);
    bucket[chartRole] = bar;
    bucket._firstLegMs = Math.min(bucket._firstLegMs || arrivedMs, arrivedMs);
    bucket._lastLegMs = Math.max(bucket._lastLegMs || arrivedMs, arrivedMs);
    bucket._legArrivedMs = bucket._legArrivedMs || {};
    bucket._legArrivedMs[chartRole] = arrivedMs;
    if (bar._barOpenMs && !bucket._barOpenMs) bucket._barOpenMs = bar._barOpenMs;

    const hasSpot = !!bucket['SPOT'];
    const hasCE = !!bucket['CE'];
    const hasPE = !!bucket['PE'];

    // If fallback timer already fired for this bar, backfill the late leg without re-running rules
    if (bucket._executed) {
      this.backfillLateLeg(timeOnly, chartRole, bar, bucket);
      return {
        status: 'backfilled',
        timeOnly,
        chartRole,
        bufferedRoles: Object.keys(bucket).filter(k => !k.startsWith('_'))
      };
    }

    // If all 3 charts have arrived for timeOnly -> process immediately!
    if (hasSpot && hasCE && hasPE) {
      if (this.syncTimers.has(timeOnly)) {
        clearTimeout(this.syncTimers.get(timeOnly));
        this.syncTimers.delete(timeOnly);
      }
      this.executeSynchronizedBar(timeOnly, bucket);
    } else {
      // 25-second fallback window for delayed 3rd leg (0ms extra wait when all 3 arrive earlier)
      if (!this.syncTimers.has(timeOnly)) {
        const timer = setTimeout(() => {
          this.syncTimers.delete(timeOnly);
          if (bucket._executed) return;
          bucket._timedOut = true;
          console.warn(`⚠️ Sync timer elapsed (25s) for ${timeOnly}. Processing with available charts:`, Object.keys(bucket).filter(k => !k.startsWith('_')));
          this.executeSynchronizedBar(timeOnly, bucket);
        }, 25000);
        this.syncTimers.set(timeOnly, timer);
      }
    }

    return {
      status: 'buffered',
      timeOnly,
      chartRole,
      bufferedRoles: Object.keys(bucket).filter(k => !k.startsWith('_'))
    };
  }

  /**
   * Computes capture + engine processing timings for a synchronized bar.
   */
  computeCaptureTiming(bucket, execStartMs, execEndMs) {
    if (!bucket || !bucket._firstLegMs) return null;
    const round1 = (v) => Math.round(v * 10) / 10;
    const barCloseMs = bucket._barOpenMs ? bucket._barOpenMs + 180000 : null;
    const isLiveClose = barCloseMs !== null && execEndMs >= barCloseMs - 5000;
    const captureDelaySec = isLiveClose
      ? Math.max(0, round1((execEndMs - barCloseMs) / 1000))
      : Math.max(0, round1((execEndMs - bucket._firstLegMs) / 1000));
    const legSpreadSec = bucket._lastLegMs
      ? Math.max(0, round1((bucket._lastLegMs - bucket._firstLegMs) / 1000))
      : 0;
    const processMs = Math.max(0, execEndMs - execStartMs);
    const legDelaysSec = {};
    if (bucket._legArrivedMs) {
      for (const leg of ['SPOT', 'CE', 'PE']) {
        if (bucket._legArrivedMs[leg]) {
          legDelaysSec[leg.toLowerCase()] = isLiveClose
            ? Math.max(0, round1((bucket._legArrivedMs[leg] - barCloseMs) / 1000))
            : Math.max(0, round1((bucket._legArrivedMs[leg] - bucket._firstLegMs) / 1000));
        }
      }
    }
    return {
      captureDelaySec,
      legSpreadSec,
      processMs,
      timedOut: !!bucket._timedOut,
      lateBackfillSec: null,
      legDelaysSec
    };
  }

  /**
   * Backfills a delayed leg that arrives after the 25s timer already evaluated timeOnly,
   * updating maps/history/syncedBars without re-running processConfluenceBar.
   */
  backfillLateLeg(timeOnly, chartRole, bar, bucket = null) {
    if (!bar) return;
    const times = this.session.times || [];
    const i = times.indexOf(timeOnly);
    const prevT = i > 0 ? times[i - 1] : null;
    let prevBar = null;
    if (chartRole === 'SPOT') {
      prevBar = prevT ? this.session.niftyMap.get(prevT) : null;
      this.deriveMissingIndicators(bar, prevBar);
      this.session.niftyMap.set(timeOnly, bar);
      const exIdx = this.session.niftyHistory.findIndex(b => b.timeOnly === timeOnly);
      if (exIdx >= 0) this.session.niftyHistory[exIdx] = bar;
      else this.session.niftyHistory.push(bar);
    } else if (chartRole === 'CE') {
      prevBar = prevT ? this.session.ceMap.get(prevT) : null;
      this.deriveMissingIndicators(bar, prevBar);
      this.session.ceMap.set(timeOnly, bar);
      const exIdx = this.session.ceHistory.findIndex(b => b.timeOnly === timeOnly);
      if (exIdx >= 0) this.session.ceHistory[exIdx] = bar;
      else this.session.ceHistory.push(bar);
      this.session.lastCEPrice = bar.close;
    } else if (chartRole === 'PE') {
      prevBar = prevT ? this.session.peMap.get(prevT) : null;
      this.deriveMissingIndicators(bar, prevBar);
      this.session.peMap.set(timeOnly, bar);
      const exIdx = this.session.peHistory.findIndex(b => b.timeOnly === timeOnly);
      if (exIdx >= 0) this.session.peHistory[exIdx] = bar;
      else this.session.peHistory.push(bar);
      this.session.lastPEPrice = bar.close;
    }

    if (this.session.syncedBars) {
      const existing = this.session.syncedBars.find(b => b.time === timeOnly);
      if (existing) {
        const key = chartRole === 'SPOT' ? 'spot' : (chartRole === 'CE' ? 'ce' : 'pe');
        existing[key] = this.serializeSyncedBar(bar);
        const nowMs = bar._receivedAtMs || Date.now();
        const barOpenMs = bar._barOpenMs || bucket?._barOpenMs || null;
        if (barOpenMs && nowMs >= barOpenMs + 175000) {
          const lateSec = Math.max(0, Math.round(((nowMs - (barOpenMs + 180000)) / 1000) * 10) / 10);
          existing.captureTiming = existing.captureTiming || {
            captureDelaySec: existing.captureDelaySec ?? null,
            legSpreadSec: null,
            processMs: 0,
            timedOut: true,
            legDelaysSec: {}
          };
          existing.captureTiming.lateBackfillSec = lateSec;
          existing.captureTiming.legDelaysSec = existing.captureTiming.legDelaysSec || {};
          existing.captureTiming.legDelaysSec[key] = lateSec;
        }
      }
    }

    console.log(`🩹 [LATE LEG BACKFILL] ${chartRole} arrived after 25s for ${timeOnly} IST; patched syncedBars without re-evaluating trades.`);
    this.emit('LIVE_BAR_SYNC', {
      timeOnly,
      cockpit: this.session.cockpit,
      activeTrade: this.session.state.activeTrade,
      pending: {
        retracement: this.session.state.pendingRetracement,
        hammer: this.session.state.pendingHammerBreak,
        ceBounce: this.session.state.pendingCEBounce,
        cprReversal: this.session.state.pendingCPRReversal,
        cprR1Breakout: this.session.state.pendingCPRR1Breakout,
        rmiReclaim: this.session.state.pendingRMIReclaim,
        rmiBounce: this.session.state.pendingRMIBounce,
        candleBAlignment: this.session.state.pendingCandleBAlignment,
        sellZoneBreakout: this.session.state.pendingSellZoneBreakout,
        ceLineBreakout: this.session.state.pendingCELineBreakout,
      },
      armedWatches: this.extractArmedWatches(this.session.state),
      allSignals: this.getFullState().allSignals,
      syncedBars: this.session.syncedBars,
      summary: this.getLiveSummary()
    });
    this.saveSessionSnapshot();

    if (timeOnly >= '15:27' && !this.session._postMarketNotified) {
      this.session._postMarketNotified = true;
      if (typeof this.onPostMarketCloseFn === 'function') {
        try {
          this.onPostMarketCloseFn(this.session.dayKey, timeOnly);
        } catch (e) {
          console.warn('⚠️ Post-market sync hook error:', e.message);
        }
      }
    }
  }

  /**
   * Evaluates the 3-chart candle through the shared confluence rules engine.
   */
  executeSynchronizedBar(timeOnly, bucket) {
    if (bucket._executed) return;
    bucket._executed = true;

    const barNifty = bucket['SPOT'] || null;
    const barCE = bucket['CE'] || null;
    const barPE = bucket['PE'] || null;

    if (!barNifty && !barCE && !barPE) return;

    // Maintain maps and history
    if (barNifty) {
      this.session.niftyMap.set(timeOnly, barNifty);
      const exIdx = this.session.niftyHistory.findIndex(b => b.timeOnly === timeOnly);
      if (exIdx >= 0) this.session.niftyHistory[exIdx] = barNifty;
      else this.session.niftyHistory.push(barNifty);
    }
    if (barCE) {
      this.session.ceMap.set(timeOnly, barCE);
      const exIdx = this.session.ceHistory.findIndex(b => b.timeOnly === timeOnly);
      if (exIdx >= 0) this.session.ceHistory[exIdx] = barCE;
      else this.session.ceHistory.push(barCE);
      this.session.lastCEPrice = barCE.close;
    }
    if (barPE) {
      this.session.peMap.set(timeOnly, barPE);
      const exIdx = this.session.peHistory.findIndex(b => b.timeOnly === timeOnly);
      if (exIdx >= 0) this.session.peHistory[exIdx] = barPE;
      else this.session.peHistory.push(barPE);
      this.session.lastPEPrice = barPE.close;
    }

    // Add timeOnly to chronological times if not present
    if (!this.session.times.includes(timeOnly)) {
      this.session.times.push(timeOnly);
      this.session.times.sort();
    }

    const times = this.session.times;
    const i = times.indexOf(timeOnly);
    const prevT = i > 0 ? times[i - 1] : null;
    const prevNifty = prevT ? this.session.niftyMap.get(prevT) : null;
    const prevCE = prevT ? this.session.ceMap.get(prevT) : null;
    const prevPE = prevT ? this.session.peMap.get(prevT) : null;

    const priorActiveTrade = this.session.state.activeTrade ? { ...this.session.state.activeTrade } : null;
    const priorExecutedCount = this.session.state.executedTrades.length;
    const priorSkippedCount = this.session.state.skippedTrades.length;
    if (!this.session._alertedWatchKeys) this.session._alertedWatchKeys = new Set();
    const priorWatchKeys = new Set(this.extractArmedWatches(this.session.state, i, timeOnly).map(w => w.watchKey));

    // Auto-derive missing indicators (e.g. if TradingView alert only sent OHLC)
    this.deriveMissingIndicators(barNifty, prevNifty);
    this.deriveMissingIndicators(barCE, prevCE);
    this.deriveMissingIndicators(barPE, prevPE);

    // Helper: get current contract file
    const currentCEFile = this.session.currentCEFile;
    const currentPEFile = this.session.currentPEFile;
    const fileForSide = (s) => (s === 'PE' ? currentPEFile : currentCEFile);

    // Call the Shared Rules Engine & measure processing time
    const execStartMs = Date.now();
    rules.processConfluenceBar({
      t: timeOnly,
      i,
      times,
      barCE,
      barPE,
      barNifty,
      prevCE,
      prevPE,
      prevNifty,
      state: this.session.state,
      opts: this.options,
      dayKey: this.session.dayKey,
      dayLabel: this.session.dayLabel,
      currentCEFile,
      currentPEFile,
      fileForSide,
      lastCEPrice: this.session.lastCEPrice,
      lastPEPrice: this.session.lastPEPrice,
      peMap: this.session.peMap,
      ceMap: this.session.ceMap,
      niftyMap: this.session.niftyMap
    });
    const execEndMs = Date.now();
    const timing = this.computeCaptureTiming(bucket, execStartMs, execEndMs);
    const captureDelaySec = timing ? timing.captureDelaySec : null;

    this.session.cockpit.lastSyncTime = timeOnly;

    // Detect state changes and emit real-time WebSocket events:
    const newActiveTrade = this.session.state.activeTrade;
    const isSameActiveTrade = !!(
      priorActiveTrade &&
      newActiveTrade &&
      priorActiveTrade.side === newActiveTrade.side &&
      priorActiveTrade.entryTime === newActiveTrade.entryTime &&
      priorActiveTrade.entryIndex === newActiveTrade.entryIndex
    );
    const hasNewEntry = !!(newActiveTrade && !isSameActiveTrade);
    const newExecutedCount = this.session.state.executedTrades.length;
    const newSkippedCount = this.session.state.skippedTrades.length;
    const armedWatches = this.extractArmedWatches(this.session.state, i, timeOnly);
    const newlyArmedWatches = armedWatches.filter(w => !priorWatchKeys.has(w.watchKey) && !this.session._alertedWatchKeys.has(w.watchKey));
    for (const w of newlyArmedWatches) this.session._alertedWatchKeys.add(w.watchKey);

    if (hasNewEntry && timing) {
      newActiveTrade.captureDelaySec = captureDelaySec;
      newActiveTrade.captureTiming = timing;
    }
    if (newExecutedCount > priorExecutedCount) {
      for (let ei = priorExecutedCount; ei < newExecutedCount; ei++) {
        const tr = this.session.state.executedTrades[ei];
        if (tr.captureDelaySec === undefined) tr.captureDelaySec = captureDelaySec;
        tr.exitDelaySec = captureDelaySec;
        if (!tr.captureTiming && timing) tr.captureTiming = timing;
      }
    }
    if (newSkippedCount > priorSkippedCount && timing) {
      for (let si = priorSkippedCount; si < newSkippedCount; si++) {
        const sk = this.session.state.skippedTrades[si];
        sk.captureDelaySec = captureDelaySec;
        sk.captureTiming = timing;
      }
    }

    let barStatus = 'SCANNING';
    let barDecision = '';
    let executedTrade = null;
    let skippedTrade = null;

    // 1. Trade Exited
    if (newExecutedCount > priorExecutedCount) {
      executedTrade = this.session.state.executedTrades[newExecutedCount - 1];
      barStatus = 'EXIT';
      barDecision = `🚪 Exited ${executedTrade.side} ${executedTrade.strike} @ ₹${executedTrade.exitPrice.toFixed(2)} | Net P&L: ₹${executedTrade.netPnL.toFixed(2)} (${executedTrade.exitReason})`;
      console.log(`\n🚪 [TRADE EXIT] ${executedTrade.side} ${executedTrade.strike} Exited @ ₹${executedTrade.exitPrice.toFixed(2)} | Net P&L: ₹${executedTrade.netPnL.toFixed(2)} (${executedTrade.grossPoints.toFixed(2)} pts) | Reason: ${executedTrade.exitReason}`);
      this.emit('WATERFALL_TRADE_EXIT', {
        trade: executedTrade,
        activeTrade: hasNewEntry ? newActiveTrade : null,
        sessionStats: this.getLiveSummary()
      });
      telegramNotifier.sendTradeExit(executedTrade, this.getLiveSummary()).catch(e => console.warn('Telegram exit err:', e.message));
    }
    // 2. Trade Entered (also handles same-bar flip exits -> immediate re-entry)
    if (hasNewEntry) {
      const cushionBars = this.options.alignmentCushionBars || 6;
      const slBuf = this.options.slBuffer !== undefined ? this.options.slBuffer : 2.50;
      const effSL = newActiveTrade.stopLoss != null
        ? (newActiveTrade.invalidationLevel ? newActiveTrade.stopLoss : Math.round((newActiveTrade.stopLoss - slBuf) * 20) / 20)
        : null;
      newActiveTrade.day = newActiveTrade.day || this.session.dayKey;
      newActiveTrade.dayLabel = newActiveTrade.dayLabel || this.session.dayLabel;
      newActiveTrade.initialStopLoss = newActiveTrade.stopLoss;
      newActiveTrade.effectiveStopLoss = effSL;
      newActiveTrade.lastPrice = newActiveTrade.entryPrice;
      newActiveTrade.incubationCushionBars = newActiveTrade.is3ChartAligned ? cushionBars : 0;
      newActiveTrade.incubationSLAlertSent = !newActiveTrade.is3ChartAligned;
      newActiveTrade.slHistory = [{
        time: timeOnly,
        type: 'INITIAL',
        oldSL: null,
        newSL: effSL ?? newActiveTrade.stopLoss,
        price: newActiveTrade.entryPrice,
        note: newActiveTrade.is3ChartAligned
          ? `18m Incubation Cushion (${cushionBars} bars) — Hard SL ₹${(effSL ?? newActiveTrade.stopLoss ?? 0).toFixed(2)} after +18m`
          : 'Initial Hard SL (Active Immediately)'
      }];
      if (!executedTrade) executedTrade = newActiveTrade;
      if (barStatus === 'SCANNING') barStatus = 'EXECUTED';
      const slTag = newActiveTrade.is3ChartAligned
        ? `SL (18m Cushion): ₹${(effSL ?? newActiveTrade.stopLoss ?? 0).toFixed(2)}`
        : `SL: ₹${(effSL ?? newActiveTrade.stopLoss ?? 0).toFixed(2)}`;
      const entryDecision = `✓ Entered ${newActiveTrade.side} ${newActiveTrade.strike} @ ₹${newActiveTrade.entryPrice.toFixed(2)} | ${slTag} | Setup: ${newActiveTrade.reasonShort || newActiveTrade.setupName}`;
      barDecision = barDecision ? `${barDecision} | ${entryDecision}` : entryDecision;
      console.log(`\n🎯 [TRADE ENTRY] ${newActiveTrade.side} ${newActiveTrade.strike} Entered @ ₹${newActiveTrade.entryPrice.toFixed(2)} | ${slTag} | Setup: ${newActiveTrade.reasonShort}`);
      this.emit('WATERFALL_TRADE_OPEN', {
        trade: newActiveTrade,
        sessionStats: this.getLiveSummary()
      });
      telegramNotifier.sendTradeOpen(newActiveTrade).catch(e => console.warn('Telegram open err:', e.message));
    }
    // 3. Position Active (Holding)
    else if (isSameActiveTrade) {
      barStatus = 'IN_POSITION';
      const optBar = newActiveTrade.side === 'CE' ? barCE : barPE;
      const curLtp = optBar ? optBar.close : (newActiveTrade.lastPrice || newActiveTrade.entryPrice);
      const curHigh = optBar ? optBar.high : curLtp;
      newActiveTrade.lastPrice = curLtp;
      newActiveTrade.barsHeld = Math.max(0, i - (newActiveTrade.entryIndex ?? i));
      const slBuf = this.options.slBuffer !== undefined ? this.options.slBuffer : 2.50;
      const effSL = newActiveTrade.stopLoss != null
        ? (newActiveTrade.invalidationLevel ? newActiveTrade.stopLoss : Math.round((newActiveTrade.stopLoss - slBuf) * 20) / 20)
        : null;
      newActiveTrade.effectiveStopLoss = effSL;

      // 18m Incubation Complete Alert: notify Live UI & Telegram right when 6-bar cushion ends so trader places Hard SL in Kite
      const reqBars = newActiveTrade.incubationCushionBars || (this.options.alignmentCushionBars || 6);
      if (newActiveTrade.is3ChartAligned && !newActiveTrade.incubationSLAlertSent && newActiveTrade.barsHeld >= reqBars && effSL != null) {
        newActiveTrade.incubationSLAlertSent = true;
        newActiveTrade.incubationEndedAt = timeOnly;
        if (!Array.isArray(newActiveTrade.slHistory)) newActiveTrade.slHistory = [];
        const incEntry = {
          time: timeOnly,
          type: 'INCUBATION_END',
          oldSL: null,
          newSL: effSL,
          price: curLtp,
          note: `18m Incubation Ended — Place Hard Kite SL @ ₹${effSL.toFixed(2)}`
        };
        newActiveTrade.slHistory.push(incEntry);
        console.log(`\n⏰ [18m INCUBATION END] ${newActiveTrade.strike} cushion ended at ${timeOnly} IST — Set Hard Kite SL @ ₹${effSL.toFixed(2)}`);
        this.emit('WATERFALL_SL_UPDATE', {
          trade: newActiveTrade,
          oldSL: null,
          newSL: effSL,
          isIncubationEnd: true,
          trailingFloor: newActiveTrade.trailingFloor ?? null,
          trailingFloorPts: newActiveTrade.trailingFloorPts ?? null,
          slEntry: incEntry
        });
        telegramNotifier.sendSLUpdate(newActiveTrade, null, effSL, false, null, true).catch(e => console.warn('Telegram 18m SL err:', e.message));
      }

      this.checkAndEmitMilestones(newActiveTrade, curLtp, curHigh, timeOnly);
      const pts = curLtp - newActiveTrade.entryPrice;
      const floorTxt = newActiveTrade.trailingFloor
        ? ` | Floor: ₹${newActiveTrade.trailingFloor.toFixed(2)} (+${(newActiveTrade.trailingFloorPts ?? (newActiveTrade.trailingFloor - newActiveTrade.entryPrice)).toFixed(1)} pts)`
        : '';
      barDecision = `🎯 Holding ${newActiveTrade.side} ${newActiveTrade.strike} @ ₹${curLtp.toFixed(2)} (${pts >= 0 ? '+' : ''}${pts.toFixed(2)} pts) | SL: ₹${(effSL ?? newActiveTrade.stopLoss ?? 0).toFixed(2)}${floorTxt}`;
    }
    // 4. Trade Skipped
    else if (newSkippedCount > priorSkippedCount) {
      skippedTrade = this.session.state.skippedTrades[newSkippedCount - 1];
      barStatus = 'SKIPPED';
      const armedSuffix = armedWatches.length ? ` | ⚡ Armed: ${armedWatches.map(w => `${w.strike} (${w.triggerText})`).join(', ')}` : '';
      barDecision = `🚫 Filter Skip: ${skippedTrade.skipReason}${armedSuffix}`;
      console.log(`\n🛡️ [SKIP] ${skippedTrade.side} ${skippedTrade.strike} skipped: ${skippedTrade.skipReason}`);
      this.emit('WATERFALL_TRADE_SKIPPED', {
        skipped: skippedTrade,
        sessionStats: this.getLiveSummary()
      });
    }
    // 5. Normal Monitored Bar (Capital Protected)
    else {
      barStatus = 'SCANNING';
      const spotClose = barNifty ? `₹${barNifty.close.toFixed(2)}` : '—';
      const spotEMA = barNifty?.ema9 ? `₹${barNifty.ema9.toFixed(2)}` : '—';
      const ceClose = barCE ? `₹${barCE.close.toFixed(2)}` : '—';
      const ceEMA = barCE?.ema9 ? `₹${barCE.ema9.toFixed(2)}` : '—';
      const peClose = barPE ? `₹${barPE.close.toFixed(2)}` : '—';
      const peEMA = barPE?.ema9 ? `₹${barPE.ema9.toFixed(2)}` : '—';

      const ceBias = barCE ? (barCE.close > barCE.ema9 ? `CE ${ceClose} > 9 EMA (${ceEMA})` : `CE ${ceClose} < 9 EMA`) : 'CE —';
      const peBias = barPE ? (barPE.close > barPE.ema9 ? `PE ${peClose} > 9 EMA` : `PE ${peClose} < 9 EMA (${peEMA})`) : 'PE —';
      const armedSuffix = armedWatches.length ? ` | ⚡ Armed: ${armedWatches.map(w => `${w.strike} (${w.triggerText})`).join(', ')}` : '';

      barDecision = `Capital Protected: Evaluated 3m bar closes (${ceBias}, ${peBias}, Spot ${spotClose}). No fresh crossover setup; awaiting confluence trigger.${armedSuffix}`;
    }

    // Evaluate daily +100 / +150 pts Hurray milestones on every synchronized bar (closed + open)
    this.checkAndEmitDailyMilestones(timeOnly, newActiveTrade ? newActiveTrade.lastPrice : null);

    // Armed Watch Pre-Alert (newly armed queues waiting 1-5 bars to fire)
    if (newlyArmedWatches.length > 0 && !newActiveTrade) {
      console.log(`\n⚡ [ARMED WATCH] ${newlyArmedWatches.map(w => `${w.strike} (${w.setup}: ${w.triggerText})`).join(' | ')}`);
      this.emit('WATERFALL_ARMED_WATCH', {
        watches: armedWatches,
        newlyArmed: newlyArmedWatches,
        timeOnly
      });
      telegramNotifier.sendArmedWatch(newlyArmedWatches, timeOnly, this.session.dayLabel).catch(e => console.warn('Telegram Armed Watch err:', e.message));
    }

    // Stop Loss / Trailing Updated (ratchet-up only; never emit wider SL or SL below locked trailing floor, and never across different trades)
    if (isSameActiveTrade && priorActiveTrade.stopLoss !== newActiveTrade.stopLoss) {
      const slBuf = this.options.slBuffer !== undefined ? this.options.slBuffer : 2.50;
      const effNewSL = newActiveTrade.stopLoss != null
        ? (newActiveTrade.invalidationLevel ? newActiveTrade.stopLoss : Math.round((newActiveTrade.stopLoss - slBuf) * 20) / 20)
        : newActiveTrade.stopLoss;
      newActiveTrade.effectiveStopLoss = effNewSL;
      const oldSL = priorActiveTrade.effectiveStopLoss ?? priorActiveTrade.stopLoss;
      const lockedFloor = newActiveTrade.trailingFloor ?? null;
      const isStrictTighten = effNewSL != null && (oldSL == null || effNewSL > oldSL) && (lockedFloor == null || effNewSL > lockedFloor);
      if (isStrictTighten) {
        if (!Array.isArray(newActiveTrade.slHistory)) newActiveTrade.slHistory = [];
        const slEntry = {
          time: timeOnly,
          type: 'SL',
          oldSL,
          newSL: effNewSL,
          price: newActiveTrade.lastPrice ?? newActiveTrade.entryPrice,
          note: 'Stop Loss Trailed'
        };
        newActiveTrade.slHistory.push(slEntry);
        console.log(`\n🛡️ [SL TRAIL] ${newActiveTrade.strike} Stop Loss moved from ₹${(oldSL || 0).toFixed(2)} -> ₹${effNewSL.toFixed(2)}`);
        this.emit('WATERFALL_SL_UPDATE', {
          trade: newActiveTrade,
          oldSL,
          newSL: effNewSL,
          trailingFloor: newActiveTrade.trailingFloor ?? null,
          trailingFloorPts: newActiveTrade.trailingFloorPts ?? null,
          slEntry
        });
        telegramNotifier.sendSLUpdate(newActiveTrade, oldSL, effNewSL).catch(e => console.warn('Telegram SL err:', e.message));
      }
    }
    if (isSameActiveTrade && newActiveTrade.trailingFloor != null && priorActiveTrade.trailingFloor !== newActiveTrade.trailingFloor) {
      const floorPts = newActiveTrade.trailingFloorPts ?? Math.round((newActiveTrade.trailingFloor - newActiveTrade.entryPrice) * 10) / 10;
      const oldFloor = priorActiveTrade.trailingFloor ?? priorActiveTrade.stopLoss;
      if (!Array.isArray(newActiveTrade.slHistory)) newActiveTrade.slHistory = [];
      const floorEntry = {
        time: timeOnly,
        type: 'FLOOR',
        oldSL: oldFloor,
        newSL: newActiveTrade.trailingFloor,
        pts: floorPts,
        price: newActiveTrade.lastPrice ?? newActiveTrade.entryPrice,
        note: `+${floorPts.toFixed(1)} pts Protected Floor`
      };
      newActiveTrade.slHistory.push(floorEntry);
      console.log(`\n🛡️ [TRAILING FLOOR] ${newActiveTrade.strike} Protected Floor raised to ₹${newActiveTrade.trailingFloor.toFixed(2)} (+${floorPts.toFixed(1)} pts)`);
      this.emit('WATERFALL_SL_UPDATE', {
        trade: newActiveTrade,
        isTrailingFloor: true,
        oldSL: oldFloor,
        newSL: newActiveTrade.stopLoss,
        trailingFloor: newActiveTrade.trailingFloor,
        trailingFloorPts: floorPts,
        slEntry: floorEntry
      });
      telegramNotifier.sendSLUpdate(newActiveTrade, oldFloor, newActiveTrade.trailingFloor, true, floorPts).catch(e => console.warn('Telegram Floor err:', e.message));
    }

    const candleAudit = {
      id: `BAR_${timeOnly.replace(':', '')}`,
      time: timeOnly,
      timeFull: `${this.session.dayKey}T${timeOnly}:00+05:30`,
      day: this.session.dayKey,
      dayLabel: this.session.dayLabel,
      status: barStatus,
      decision: barDecision,
      captureDelaySec: captureDelaySec,
      captureTiming: timing,
      spot: this.serializeSyncedBar(barNifty),
      ce: this.serializeSyncedBar(barCE),
      pe: this.serializeSyncedBar(barPE),
      trade: executedTrade,
      skipped: skippedTrade
    };

    if (!this.session.syncedBars) this.session.syncedBars = [];
    const existingIdx = this.session.syncedBars.findIndex(b => b.time === timeOnly);
    if (existingIdx >= 0) {
      this.session.syncedBars[existingIdx] = candleAudit;
    } else {
      this.session.syncedBars.push(candleAudit);
    }

    console.log(`📊 [3m BAR AUDIT] ${timeOnly} IST | Status: ${barStatus} | ${barDecision}`);

    // Always emit full synchronized bar snapshot
    this.emit('LIVE_BAR_SYNC', {
      timeOnly,
      cockpit: this.session.cockpit,
      activeTrade: this.session.state.activeTrade,
      pending: {
        retracement: this.session.state.pendingRetracement,
        hammer: this.session.state.pendingHammerBreak,
        ceBounce: this.session.state.pendingCEBounce,
        cprReversal: this.session.state.pendingCPRReversal,
        cprR1Breakout: this.session.state.pendingCPRR1Breakout,
        rmiReclaim: this.session.state.pendingRMIReclaim,
        rmiBounce: this.session.state.pendingRMIBounce,
        candleBAlignment: this.session.state.pendingCandleBAlignment,
        sellZoneBreakout: this.session.state.pendingSellZoneBreakout,
        ceLineBreakout: this.session.state.pendingCELineBreakout,
      },
      armedWatches,
      allSignals: this.getFullState().allSignals,
      syncedBars: this.session.syncedBars,
      latestBar: candleAudit,
      dailyProfitMilestones: this.session.dailyProfitMilestones,
      summary: this.getLiveSummary()
    });

    this.saveSessionSnapshot();

    if (timeOnly >= '15:27' && !this.session._postMarketNotified) {
      this.session._postMarketNotified = true;
      if (typeof this.onPostMarketCloseFn === 'function') {
        try {
          this.onPostMarketCloseFn(this.session.dayKey, timeOnly);
        } catch (e) {
          console.warn('⚠️ Post-market sync hook error:', e.message);
        }
      }
    }
  }

  /**
   * Persist full indicator snapshot for syncedBars (Spot, CE, PE) so sessions & CSV exports retain parity.
   */
  serializeSyncedBar(bar) {
    if (!bar) return null;
    return {
      symbol: bar.symbol,
      close: bar.close,
      open: bar.open,
      high: bar.high,
      low: bar.low,
      ema9: bar.ema9,
      ema20: bar.ema20,
      ema200: bar.ema200,
      vwap: bar.vwap,
      pp: bar.pp,
      r1: bar.r1,
      s1: bar.s1,
      r3: bar.r3,
      s3: bar.s3,
      cr: bar.cr,
      cs: bar.cs,
      rmiCenter: bar.rmiCenter,
      longStop: bar.longStop,
      shortStop: bar.shortStop,
      longSignal: bar.longSignal,
      shortSignal: bar.shortSignal,
      emaBuyHM: bar.emaBuyHM,
      emaSellHM: bar.emaSellHM,
      rsi: bar.rsi,
      volStrength: bar.volStrength,
      priceStrength: bar.priceStrength
    };
  }

  deriveMissingIndicators(bar, prevBar) {
    if (!bar) return;
    // 1. EMA 9
    if (bar.ema9 == null || isNaN(bar.ema9)) {
      if (prevBar && prevBar.ema9 != null) {
        bar.ema9 = Math.round(((bar.close * (2 / 10)) + (prevBar.ema9 * (8 / 10))) * 100) / 100;
      } else {
        bar.ema9 = bar.close;
      }
    }
    // 2. EMA 20
    if (bar.ema20 == null || isNaN(bar.ema20)) {
      if (prevBar && prevBar.ema20 != null) {
        bar.ema20 = Math.round(((bar.close * (2 / 21)) + (prevBar.ema20 * (19 / 21))) * 100) / 100;
      } else {
        bar.ema20 = bar.close;
      }
    }
    // 3. EMA 200
    if (bar.ema200 == null || isNaN(bar.ema200)) {
      if (prevBar && prevBar.ema200 != null) {
        bar.ema200 = Math.round(((bar.close * (2 / 201)) + (prevBar.ema200 * (199 / 201))) * 100) / 100;
      } else {
        bar.ema200 = bar.close;
      }
    }
    // 4. CPR PP
    if (bar.pp == null || isNaN(bar.pp)) {
      bar.pp = prevBar?.pp || Math.round(((bar.high + bar.low + bar.close) / 3) * 100) / 100;
    }
    // 5. Long & Short 9 EMA Signals (only derive if alert omitted them)
    const prevC = prevBar ? prevBar.close : bar.open;
    const prevE = prevBar ? prevBar.ema9 : bar.ema9;
    if (bar.longSignal == null || isNaN(bar.longSignal)) {
      bar.longSignal = (bar.close > bar.ema9 && prevC <= prevE) ? 1 : 0;
    }
    if (bar.shortSignal == null || isNaN(bar.shortSignal)) {
      bar.shortSignal = (bar.close < bar.ema9 && prevC >= prevE) ? 1 : 0;
    }
    // 6. RMI Center
    if (bar.rmiCenter == null || isNaN(bar.rmiCenter)) {
      bar.rmiCenter = bar.rsi != null ? bar.rsi : (prevBar?.rmiCenter || 50.0);
    }
  }

  /**
   * Manually exit the currently active trade (e.g. from UI discretionary target exit).
   */
  manualExitActiveTrade(reason = 'Manual Discretionary Exit (Target Reached)') {
    const active = this.session.state.activeTrade;
    if (!active) return { success: false, message: 'No active trade to exit' };

    const isCE = active.side === 'CE';
    const optBar = isCE ? this.session.cockpit.ce : this.session.cockpit.pe;
    const exitPrice = optBar?.close || (isCE ? this.session.lastCEPrice : this.session.lastPEPrice) || active.entryPrice;
    const grossPoints = Math.round((exitPrice - active.entryPrice) * 100) / 100;
    const lotSize = active.lotSize || this.options.lotSize || 75;
    const grossPnL = Math.round(grossPoints * lotSize * 100) / 100;
    const comm = (this.options.commission || 20) * 2;
    const netPnL = Math.round((grossPnL - comm) * 100) / 100;
    const timeOnly = this.session.cockpit.lastSyncTime || new Date().toLocaleTimeString('en-US', { hour12: false, timeZone: 'Asia/Kolkata' }).substring(0, 5);

    const peakHigh = active.maxHigh ? Math.max(active.maxHigh, exitPrice) : exitPrice;
    const maxPointsRun = Math.round((peakHigh - active.entryPrice) * 100) / 100;
    const troughLow = active.minLow !== undefined ? Math.min(active.minLow, exitPrice) : exitPrice;
    const minPointsRun = Math.round((troughLow - active.entryPrice) * 100) / 100;

    const normalizedEntryTime = (active.entryTime && /^\d{2}:\d{2}$/.test(active.entryTime))
      ? `${this.session.dayKey}T${active.entryTime}:00+05:30`
      : active.entryTime;
    const tradeRecord = {
      ...active,
      id: `T${this.session.state.executedTrades.length + 1}`,
      entryTime: normalizedEntryTime,
      exitTime: `${this.session.dayKey}T${timeOnly}:00+05:30`,
      exitPrice: exitPrice,
      exitReason: reason,
      grossPoints: grossPoints,
      grossPnL: grossPnL,
      commission: comm,
      netPnL: netPnL,
      isWin: netPnL > 0,
      peakHigh: peakHigh,
      maxPointsRun: maxPointsRun,
      troughLow: troughLow,
      minPointsRun: minPointsRun,
      is25pointsReached: maxPointsRun >= 25.0,
      is30pointsReached: maxPointsRun >= 30.0,
      is50pointsReached: maxPointsRun >= 50.0,
      milestones: active.milestones || {},
      reasoning: `${active.reasoning || ''} • 🚪 ${reason}`
    };

    this.session.state.executedTrades.push(tradeRecord);
    this.session.state.activeTrade = null;
    this.checkAndEmitDailyMilestones(timeOnly);
    this.saveSessionSnapshot();

    console.log(`\n🚪 [MANUAL EXIT] ${tradeRecord.side} ${tradeRecord.strike} Exited @ ₹${exitPrice.toFixed(2)} | Net P&L: ₹${netPnL.toFixed(2)} (${grossPoints.toFixed(2)} pts) | Reason: ${reason}`);

    this.emit('WATERFALL_TRADE_EXIT', {
      trade: tradeRecord,
      activeTrade: null,
      sessionStats: this.getLiveSummary()
    });
    telegramNotifier.sendTradeExit(tradeRecord, this.getLiveSummary()).catch(e => console.warn('Telegram manual exit err:', e.message));

    return { success: true, trade: tradeRecord };
  }

  getLiveSummary() {
    const executed = this.session.state.executedTrades || [];
    const skipped = this.session.state.skippedTrades || [];

    const winTrades = executed.filter(t => t.netPnL > 0);
    const lossTrades = executed.filter(t => t.netPnL < 0);
    const breakevenTrades = executed.filter(t => t.netPnL === 0);

    const totalGrossPnL = Math.round(executed.reduce((acc, t) => acc + (t.grossPnL || (t.grossPoints * (t.lotSize || 75)) || 0), 0) * 100) / 100;
    const totalCommission = Math.round(executed.reduce((acc, t) => acc + (t.commission || 40), 0) * 100) / 100;
    const totalNetPnL = Math.round(executed.reduce((acc, t) => acc + (t.netPnL || 0), 0) * 100) / 100;
    const totalGrossPoints = Math.round(executed.reduce((acc, t) => acc + (t.grossPoints || 0), 0) * 100) / 100;

    const grossProfit = Math.round(winTrades.reduce((acc, t) => acc + (t.netPnL || 0), 0) * 100) / 100;
    const grossLoss = Math.round(Math.abs(lossTrades.reduce((acc, t) => acc + (t.netPnL || 0), 0)) * 100) / 100;
    const profitFactor = grossLoss > 0 ? Math.round((grossProfit / grossLoss) * 100) / 100 : (grossProfit > 0 ? 999 : 0);

    const totalTrades = executed.length;
    const winRate = totalTrades > 0 ? Math.round((winTrades.length / totalTrades) * 1000) / 10 : 0;
    const avgWin = winTrades.length > 0 ? Math.round((grossProfit / winTrades.length) * 100) / 100 : 0;
    const avgLoss = lossTrades.length > 0 ? Math.round((grossLoss / lossTrades.length) * 100) / 100 : 0;
    const riskReward = avgLoss > 0 ? Math.round((avgWin / avgLoss) * 100) / 100 : 0;

    // Running drawdown calculation
    let runningNetEquity = 0;
    let peakNetEquity = 0;
    let maxDrawdown = 0;

    for (const t of executed) {
      runningNetEquity += (t.netPnL || 0);
      if (runningNetEquity > peakNetEquity) peakNetEquity = runningNetEquity;
      const dd = peakNetEquity - runningNetEquity;
      if (dd > maxDrawdown) maxDrawdown = dd;
    }

    const runner25Trades = executed.filter(t => t.is25pointsReached || (t.maxPointsRun >= 25.0) || t.milestones?.pts25?.reached).length;
    const runner30Trades = executed.filter(t => t.is30pointsReached || (t.maxPointsRun >= 30.0) || t.milestones?.pts30?.reached).length;
    const runner50Trades = executed.filter(t => t.is50pointsReached || (t.maxPointsRun >= 50.0) || t.milestones?.pts50?.reached).length;

    const syncDelays = (this.session.syncedBars || [])
      .map(b => b.captureDelaySec)
      .filter(v => v !== null && v !== undefined && !isNaN(v));
    const maxCaptureDelaySec = syncDelays.length ? Math.max(...syncDelays) : null;
    const avgCaptureDelaySec = syncDelays.length
      ? Math.round((syncDelays.reduce((a, b) => a + b, 0) / syncDelays.length) * 10) / 10
      : null;

    return {
      totalTrades,
      winTrades: winTrades.length,
      lossTrades: lossTrades.length,
      breakevenTrades: breakevenTrades.length,
      winRate,
      totalGrossPnL,
      totalCommission,
      totalNetPnL,
      totalGrossPoints,
      grossProfit,
      grossLoss,
      profitFactor,
      avgWin,
      avgLoss,
      riskReward,
      maxDrawdown: Math.round(maxDrawdown * 100) / 100,
      skippedTradesCount: skipped.length,
      maxCaptureDelaySec,
      avgCaptureDelaySec,
      runner25Trades,
      runner30Trades,
      runner50Trades,
      runner25Pct: totalTrades > 0 ? Math.round((runner25Trades / totalTrades) * 1000) / 10 : 0,
      runner30Pct: totalTrades > 0 ? Math.round((runner30Trades / totalTrades) * 1000) / 10 : 0,
      runner50Pct: totalTrades > 0 ? Math.round((runner50Trades / totalTrades) * 1000) / 10 : 0
    };
  }

  getFullState() {
    const executed = (this.session.state.executedTrades || []).map(t => ({ ...t, status: 'EXECUTED' }));
    const skipped = (this.session.state.skippedTrades || []).map(s => ({ ...s, status: 'SKIPPED' }));
    const allSignals = [...executed, ...skipped].sort((a, b) => ((a.time || a.entryTime || '') > (b.time || b.entryTime || '') ? 1 : -1));

    return {
      status: 'ok',
      dayKey: this.session.dayKey,
      dayLabel: this.session.dayLabel,
      currentCEFile: this.session.currentCEFile,
      currentPEFile: this.session.currentPEFile,
      lastSpotPrice: this.session.lastSpotPrice,
      lastCEPrice: this.session.lastCEPrice,
      lastPEPrice: this.session.lastPEPrice,
      cockpit: this.session.cockpit,
      activeTrade: this.session.state.activeTrade,
      pending: {
        retracement: this.session.state.pendingRetracement,
        hammer: this.session.state.pendingHammerBreak,
        ceBounce: this.session.state.pendingCEBounce,
        cprReversal: this.session.state.pendingCPRReversal,
        cprR1Breakout: this.session.state.pendingCPRR1Breakout,
        rmiReclaim: this.session.state.pendingRMIReclaim,
        rmiBounce: this.session.state.pendingRMIBounce,
        candleBAlignment: this.session.state.pendingCandleBAlignment,
        sellZoneBreakout: this.session.state.pendingSellZoneBreakout,
        ceLineBreakout: this.session.state.pendingCELineBreakout,
      },
      zones: {
        buyZones: this.session.state.buyZones || { CE: null, PE: null },
        sellZones: this.session.state.sellZones || { CE: null, PE: null },
      },
      strategyState: {
        buyZones: this.session.state.buyZones || { CE: null, PE: null },
        sellZones: this.session.state.sellZones || { CE: null, PE: null },
        justExitedReason: this.session.state.justExitedReason ?? null,
        justExitedSide: this.session.state.justExitedSide ?? null,
        justExitedNetPnL: this.session.state.justExitedNetPnL ?? null,
        dailyConsecutiveLosses: this.session.state.dailyConsecutiveLosses ?? 0,
        dailyLosses: this.session.state.dailyLosses ?? 0,
        dayHigh: this.session.state.dayHigh ?? null,
        dayLow: this.session.state.dayLow ?? null,
        lastCETouchIndex: this.session.state.lastCETouchIndex || { CE: -999, PE: -999 },
        last200EMAReject: this.session.state.last200EMAReject || null,
      },
      alertedWatchKeys: Array.from(this.session._alertedWatchKeys || []),
      dailyProfitMilestones: this.session.dailyProfitMilestones,
      armedWatches: this.extractArmedWatches(this.session.state),
      executedTrades: this.session.state.executedTrades,
      skippedTrades: this.session.state.skippedTrades,
      syncedBars: this.session.syncedBars || [],
      allSignals,
      summary: this.getLiveSummary()
    };
  }

  /**
   * Normalizes active queued setups (when flat) into standardized Armed Watch objects
   * so Live UI and Telegram can pre-alert the trader 1-4 bars ahead of entry confirmation.
   */
  extractArmedWatches(state, currentIdx = null, timeOnly = null) {
    if (!state || state.activeTrade) return [];
    const curTime = timeOnly || this.session?.cockpit?.lastSyncTime || '';
    const endTime = this.options?.entryEndTime || '14:45';
    if (curTime && curTime >= endTime) return [];
    const watches = [];
    const curIdx = currentIdx !== null ? currentIdx : Math.max(0, (this.session?.times?.length || 1) - 1);
    const strikeLabel = (fileOrSide, side) => {
      if (fileOrSide) return rules.cleanStrikeName(fileOrSide);
      const sym = side === 'PE' ? this.session?.currentPEFile : this.session?.currentCEFile;
      return sym ? rules.cleanStrikeName(sym) : (side || 'NIFTY');
    };

    const sz = state.pendingSellZoneBreakout;
    if (sz && sz.active && (sz.expireIndex == null || curIdx < sz.expireIndex)) {
      const label = sz.trapKind === 'SHORT_STOP' ? 'Setup 18B CE Short Stop Breakout' : 'Setup 18 Sell Zone Breakout';
      watches.push({
        watchKey: `SZ:${sz.side}:${sz.ceiling != null ? Number(sz.ceiling).toFixed(2) : sz.signalIndex}`,
        setup: label,
        side: sz.side,
        strike: strikeLabel(sz.file, sz.side),
        triggerText: sz.ceiling != null ? `Close > ₹${Number(sz.ceiling).toFixed(2)}` : 'Breakout close',
        triggerPrice: sz.ceiling ?? null,
        refLow: sz.signalLow ?? null,
        armedTime: sz.triggerTime || '—',
        barsLeft: sz.expireIndex != null ? Math.max(0, sz.expireIndex - curIdx) : null
      });
    }

    const r1 = state.pendingCPRR1Breakout;
    if (r1 && r1.active && curIdx < r1.signalIndex + 5) {
      watches.push({
        watchKey: `R1B:${r1.side}:${r1.signalIndex}`,
        setup: 'Setup 19 Option CPR R1 Breakout',
        side: r1.side,
        strike: r1.strike || strikeLabel(r1.file, r1.side),
        triggerText: 'Close > R1 & 9 EMA (3-Chart + Spot cleared)',
        triggerPrice: null,
        refLow: null,
        armedTime: r1.skipTime || '—',
        barsLeft: Math.max(0, (r1.signalIndex + 5) - curIdx)
      });
    }

    const rmi = state.pendingRMIReclaim;
    if (rmi && rmi.active && curIdx < rmi.signalIndex + 3) {
      watches.push({
        watchKey: `RMI:${rmi.side}:${rmi.signalIndex}`,
        setup: 'Setup 12 RMI Center Reclaim',
        side: rmi.side,
        strike: strikeLabel(rmi.file, rmi.side),
        triggerText: rmi.rmiCenter != null ? `Close > RMI ₹${Number(rmi.rmiCenter).toFixed(2)}` : 'Close > RMI Center',
        triggerPrice: rmi.rmiCenter ?? null,
        refLow: rmi.signalLow ?? null,
        armedTime: rmi.signalTime || '—',
        barsLeft: Math.max(0, (rmi.signalIndex + 3) - curIdx)
      });
    }

    const ceb = state.pendingCEBounce;
    if (ceb && ceb.active && curIdx < ceb.signalIndex + 1) {
      watches.push({
        watchKey: `CEB:${ceb.side}:${ceb.signalIndex}`,
        setup: 'Setup 10 Chandelier Springboard',
        side: ceb.side,
        strike: strikeLabel(ceb.file, ceb.side),
        triggerText: ceb.candleAClose != null ? `Close > ₹${Number(ceb.candleAClose).toFixed(2)}` : 'Green follow-through close',
        triggerPrice: ceb.candleAClose ?? null,
        refLow: ceb.candleALow != null ? Math.round((ceb.candleALow - 2.5) * 100) / 100 : null,
        armedTime: ceb.candleATime || '—',
        barsLeft: Math.max(0, (ceb.signalIndex + 1) - curIdx)
      });
    }

    const cb = state.pendingCandleBAlignment;
    if (cb && cb.active && curIdx < cb.signalIndex + 1) {
      watches.push({
        watchKey: `CB13:${cb.side}:${cb.signalIndex}`,
        setup: 'Setup 13 Candle B Trend Breakout',
        side: cb.side,
        strike: strikeLabel(cb.file, cb.side),
        triggerText: cb.signalHigh != null ? `Close > ₹${Number(cb.signalHigh).toFixed(2)} (3-Chart)` : '3-Chart Candle B Breakout',
        triggerPrice: cb.signalHigh ?? null,
        refLow: cb.signalLow ?? null,
        armedTime: cb.candleATime || '—',
        barsLeft: Math.max(0, (cb.signalIndex + 1) - curIdx)
      });
    }

    const ret = state.pendingRetracement;
    if (ret && ret.active && (ret.signalIndex == null || curIdx < ret.signalIndex + 10)) {
      watches.push({
        watchKey: `RET:${ret.side}:${ret.signalIndex}`,
        setup: '50% Discount Retracement Queue',
        side: ret.side,
        strike: ret.strike || strikeLabel(ret.file, ret.side),
        triggerText: ret.floor != null && ret.signalHigh != null
          ? `Pullback / hold [₹${Number(ret.floor).toFixed(1)}–₹${Number(ret.signalHigh).toFixed(1)}]`
          : 'Discount pullback hold',
        triggerPrice: ret.signalHigh ?? null,
        refLow: ret.signalLow ?? ret.floor ?? null,
        armedTime: 'Queued',
        barsLeft: ret.signalIndex != null ? Math.max(0, (ret.signalIndex + 10) - curIdx) : null
      });
    }

    const rev = state.pendingCPRReversal;
    if (rev && rev.active && curIdx < rev.signalIndex + 1) {
      watches.push({
        watchKey: `REV:${rev.targetSide}:${rev.signalIndex}`,
        setup: 'Setup 12 Opposite CPR R1 Reversal',
        side: rev.targetSide,
        strike: rev.targetStrike || strikeLabel(rev.targetFile, rev.targetSide),
        triggerText: rev.oppBar0Close != null ? `Green close > ₹${Number(rev.oppBar0Close).toFixed(2)}` : 'Green reversal confirm',
        triggerPrice: rev.oppBar0Close ?? null,
        refLow: rev.oppBar0Low != null ? Math.round((rev.oppBar0Low - 1) * 100) / 100 : null,
        armedTime: rev.triggerTime || '—',
        barsLeft: Math.max(0, (rev.signalIndex + 1) - curIdx)
      });
    }

    const cel = state.pendingCELineBreakout;
    if (cel && cel.active && (cel.expireIndex == null || curIdx < cel.expireIndex)) {
      watches.push({
        watchKey: `CEL:${cel.side}:${cel.signalIndex}`,
        setup: 'Setup 17 CE Line Wick Breakout',
        side: cel.side,
        strike: strikeLabel(cel.file, cel.side),
        triggerText: cel.targetHigh != null ? `Close > ₹${Number(cel.targetHigh).toFixed(2)}` : 'CE Wick Breakout',
        triggerPrice: cel.targetHigh ?? null,
        refLow: cel.signalLow ?? null,
        armedTime: cel.signalTime || '—',
        barsLeft: cel.expireIndex != null ? Math.max(0, cel.expireIndex - curIdx) : null
      });
    }

    const rmib = state.pendingRMIBounce;
    if (rmib && (rmib.supportIndex == null || curIdx < rmib.supportIndex + 2)) {
      watches.push({
        watchKey: `RMIB:${rmib.side}:${rmib.supportIndex}`,
        setup: 'RMI Bounce Support Queue',
        side: rmib.side,
        strike: strikeLabel(rmib.file, rmib.side),
        triggerText: rmib.rmiCenter != null ? `Confirm > RMI ₹${Number(rmib.rmiCenter).toFixed(2)}` : 'RMI Bounce Confirm',
        triggerPrice: rmib.rmiCenter ?? null,
        refLow: null,
        armedTime: rmib.supportTime || '—',
        barsLeft: rmib.supportIndex != null ? Math.max(0, (rmib.supportIndex + 2) - curIdx) : null
      });
    }

    return watches;
  }
}

// Singleton live engine instance
const liveEngine = new LiveWaterfallEngine();

module.exports = {
  LiveWaterfallEngine,
  liveEngine
};

