'use strict';
const C = require('./catalog');

/** How long Active 1 waits for an ActiveIdentifier write sent in the same HomeKit action. */
const ACTIVE_ON_DEFER_MS = 400;

/**
 * Television-service "mode pickers" (published as external accessories, one per TV, so the Home app
 * shows each as its own tile with power plus a radio-style input list).
 *
 * def: { key, name, offButton, inputs: [{ id, name, button, status, requires? }], defaultInput,
 *        isOn(model, input) }
 * - Active 0 taps offButton (if anything is on). Active 1 taps the last selected input (or the default).
 * - 0.4.10: Active 1 waits ACTIVE_ON_DEFER_MS for an ActiveIdentifier write from the same HomeKit
 *   action (scenes/automations send both); if one arrives, only that input's button is tapped.
 * - 0.4.10: no Timberline input is refused for lack of 30 A shore (channel 90). Off shore the
 *   Timberline burns diesel until it is plugged into 30 A, then switches to electric.
 * - Selecting an input taps its button (Active becomes 1 once the controller reports it).
 * - ActiveIdentifier / Active follow live controller state.
 */
function makeTvDefs() {
  const M = C.AC_MODES;
  const T = C.TIMBERLINE;
  return [
    {
      key: 'tv-ac', name: 'RV A/C', offButton: M.off, defaultInput: 1,
      inputs: [
        { id: 1, name: 'Cool', button: M.cool, status: M.cool },
        { id: 2, name: 'Heat', button: M.heat, status: M.heat },
        { id: 3, name: 'Dry', button: M.dry, status: M.dry },
        { id: 4, name: 'Fan Only', button: M.fan, status: M.fan },
      ],
      watch: [M.off, M.cool, M.heat, M.dry, M.fan],
      current(model) {
        for (const i of this.inputs) if (model.isOn(i.status)) return i;
        return null;
      },
    },
    {
      key: 'tv-timberline', name: 'Timberline', offButton: T.off.button, defaultInput: 1,
      inputs: [
        { id: 1, name: 'Diesel', button: 77, status: 82 },
        // 0.4.10: no shore gate on Electric either; off 30 A shore the Timberline burns diesel until plugged in.
        { id: 2, name: 'Electric', button: 78, status: 83 },
        // 0.4.10: no shore gate; the Timberline accepts Diesel & Electric off 30 A shore and runs the burner.
        { id: 3, name: 'Diesel & Electric', button: 79, status: 84 },
      ],
      watch: [T.off.status, 82, 83, 84, C.DASH.timberlineElectricAvailable],
      // Precedence: Both, then Electric, then Diesel. 0.4.10: 83 and 84 count whether or not 90
      // (30 A shore) is available, so Home shows the chosen mode and Off still turns the Timberline off.
      current(model) {
        if (model.isOn(84)) return this.inputs[2];
        if (model.isOn(83)) return this.inputs[1];
        if (model.isOn(82)) return this.inputs[0];
        return null;
      },
    },
  ];
}

function makeTvHandler(Base) {
  return class TvPicker extends Base {
    constructor(p, a, def) {
      super(p, a, def);
      const Ch = this.Ch, S = this.S;
      def.watch.forEach((i) => this.watch.add(i));
      this.lastInput = def.defaultInput;
      this.pending = null; // { id, at } optimistic selection until the controller confirms
      this.deferredOn = null; // timer for a deferred Active 1 (waiting for ActiveIdentifier)
      this.onQueue = Promise.resolve(); // serializes deferred power-on taps
      this.onToken = 0; // bumped by input selections and Off, so a deferred power-on that lost the race does nothing
      const tv = this.tv = this.service(S.Television, def.name);
      tv.setCharacteristic(Ch.ConfiguredName, def.name);
      tv.setCharacteristic(Ch.SleepDiscoveryMode, Ch.SleepDiscoveryMode.ALWAYS_DISCOVERABLE);
      tv.getCharacteristic(Ch.Active).onGet(this.g(() => this.active())).onSet(this.s((v) => this.setActive(v)));
      tv.getCharacteristic(Ch.ActiveIdentifier).onGet(this.g(() => this.activeId())).onSet(this.s((v) => this.select(v)));
      tv.getCharacteristic(Ch.RemoteKey).onSet(() => {});
      for (const i of def.inputs) {
        const s = this.service(S.InputSource, i.name, 'input-' + i.id);
        s.setCharacteristic(Ch.Identifier, i.id)
          .setCharacteristic(Ch.ConfiguredName, i.name)
          .setCharacteristic(Ch.IsConfigured, Ch.IsConfigured.CONFIGURED)
          .setCharacteristic(Ch.InputSourceType, Ch.InputSourceType.OTHER)
          .setCharacteristic(Ch.CurrentVisibilityState, Ch.CurrentVisibilityState.SHOWN);
        try { tv.addLinkedService(s); } catch (e) { /* already linked */ }
      }
      this.prune();
    }

    cur() { return this.def.current(this.model); }
    active() {
      if (this.pending && Date.now() - this.pending.at < 6000) return this.pending.active;
      return this.cur() ? 1 : 0;
    }
    activeId() {
      if (this.pending && Date.now() - this.pending.at < 6000 && this.pending.id) return this.pending.id;
      const c = this.cur();
      return c ? c.id : this.lastInput;
    }

    /** True while a selection is still waiting for the controller to confirm it. */
    selectionPending() {
      return !!(this.pending && this.pending.active === 1 && Date.now() - this.pending.at < 6000);
    }

    cancelDeferredOn() {
      if (this.deferredOn) { clearTimeout(this.deferredOn); this.deferredOn = null; }
    }

    /** Info suffix when an electric Timberline input is chosen while 90 (30 A shore) is unavailable. */
    shoreNote(id) {
      if (this.def.key !== 'tv-timberline' || (id !== 2 && id !== 3)) return '';
      const st = this.model.state(C.DASH.timberlineElectricAvailable);
      if (st && !this.model.isAvailable(C.DASH.timberlineElectricAvailable)) return ' (no 30 A shore power; the Timberline burns diesel until plugged in)';
      return '';
    }

    async select(id) {
      // An input chosen in the same HomeKit action replaces a deferred power-on tap.
      const deferred = !!this.deferredOn;
      this.cancelDeferredOn();
      this.onToken++;
      const input = this.def.inputs.find((i) => i.id === id);
      if (!input) throw this.notAllowed();
      if (input.requires && !this.model.isAvailable(input.requires)) {
        this.log.warn('[' + this.def.name + '] ' + input.name + ' needs 30 A shore power; the controller has it disabled.');
        throw this.notAllowed();
      }
      this.lastInput = id;
      const c = this.cur();
      if (c && c.id === id) return true;
      // Already asked for this input and the controller has not answered yet: don't tap again
      // (these buttons toggle, so a second tap could turn it back off).
      if (!deferred && this.selectionPending() && this.pending.id === id) return true;
      this.pending = { id, active: 1, at: Date.now() };
      this.log.info('[' + this.def.name + '] ' + input.name + this.shoreNote(id));
      return this.model.tap(input.button);
    }

    async setActive(v) {
      if (v === 0) {
        this.cancelDeferredOn();
        this.onToken++;
        if (!this.cur()) return true;
        this.pending = { id: null, active: 0, at: Date.now() };
        this.log.info('[' + this.def.name + '] Off');
        return this.model.tap(this.def.offButton);
      }
      if (this.cur()) return true;
      if (this.selectionPending()) return true; // a selection is on its way; don't tap again
      if (this.deferredOn) return true; // already waiting
      this.deferredOn = setTimeout(() => {
        this.deferredOn = null;
        const token = this.onToken;
        this.onQueue = this.onQueue.then(() => this.powerOnLast(token)).catch((e) => this.log.error('[' + this.def.name + '] power on: ' + (e && e.stack || e)));
      }, this.p.cfg.tvActiveOnDeferMs ?? ACTIVE_ON_DEFER_MS);
      if (this.deferredOn.unref) this.deferredOn.unref();
      return true;
    }

    /** Deferred Active 1: no ActiveIdentifier arrived, so turn on with the last selected input. */
    async powerOnLast(token) {
      if (token !== this.onToken) return true; // an input was selected or Off was sent meanwhile
      if (!this.model.connected) { this.log.warn('[' + this.def.name + '] Not connected to the controller; power on not sent.'); return false; }
      if (this.cur() || this.selectionPending()) return true;
      let id = this.lastInput;
      const input = this.def.inputs.find((i) => i.id === id);
      if (input && input.requires && !this.model.isAvailable(input.requires)) id = this.def.defaultInput;
      return this.select(id);
    }

    dispose() {
      this.cancelDeferredOn();
      super.dispose();
    }

    refresh() {
      const c = this.cur();
      if (c) this.lastInput = c.id;
      if (this.pending) {
        const done = this.pending.active === 0 ? !c : (c && c.id === this.pending.id);
        if (done || Date.now() - this.pending.at >= 6000) this.pending = null;
      }
      this.upd(this.tv, this.Ch.Active, this.active());
      this.upd(this.tv, this.Ch.ActiveIdentifier, this.activeId());
    }
  };
}

module.exports = { makeTvDefs, makeTvHandler };
