'use strict';
const C = require('./catalog');

/**
 * Television-service "mode pickers" (published as external accessories, one per TV, so the Home app
 * shows each as its own tile with power plus a radio-style input list).
 *
 * def: { key, name, offButton, inputs: [{ id, name, button, status, requires? }], defaultInput,
 *        isOn(model, input) }
 * - Active 0 taps offButton (if anything is on). Active 1 taps the last selected input (or the default).
 * - Selecting an input taps its button (Active becomes 1 once the controller reports it).
 * - ActiveIdentifier / Active follow live controller state.
 */
function makeTvDefs() {
  const M = C.AC_MODES;
  const T = C.TIMBERLINE;
  const electricOK = (model) => (model.state(C.DASH.timberlineElectricAvailable) ? model.isAvailable(C.DASH.timberlineElectricAvailable) : true);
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
        { id: 2, name: 'Electric', button: 78, status: 83, requires: C.DASH.timberlineElectricAvailable },
        { id: 3, name: 'Diesel & Electric', button: 79, status: 84, requires: C.DASH.timberlineElectricAvailable },
      ],
      watch: [T.off.status, 82, 83, 84, C.DASH.timberlineElectricAvailable],
      // Same precedence as RV Remote's TimberlineStatus: Both, then Electric, then Diesel; electric
      // states only count while 90 is available (30 A shore).
      current(model) {
        const ok = electricOK(model);
        if (ok && model.isOn(84)) return this.inputs[2];
        if (ok && model.isOn(83)) return this.inputs[1];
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

    async select(id) {
      const input = this.def.inputs.find((i) => i.id === id);
      if (!input) throw this.notAllowed();
      if (input.requires && !this.model.isAvailable(input.requires)) {
        this.log.warn('[' + this.def.name + '] ' + input.name + ' needs 30 A shore power; the controller has it disabled.');
        throw this.notAllowed();
      }
      this.lastInput = id;
      const c = this.cur();
      if (c && c.id === id) return true;
      this.pending = { id, active: 1, at: Date.now() };
      this.log.info('[' + this.def.name + '] ' + input.name);
      return this.model.tap(input.button);
    }

    async setActive(v) {
      if (v === 0) {
        if (!this.cur()) return true;
        this.pending = { id: null, active: 0, at: Date.now() };
        this.log.info('[' + this.def.name + '] Off');
        return this.model.tap(this.def.offButton);
      }
      if (this.cur()) return true;
      let id = this.lastInput;
      const input = this.def.inputs.find((i) => i.id === id);
      if (input && input.requires && !this.model.isAvailable(input.requires)) id = this.def.defaultInput;
      return this.select(id);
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
