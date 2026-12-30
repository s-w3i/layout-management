import { compatible, locationRule, type PutawayPlan } from "../shared/putaway.js";
import type { AsrsLoad, AsrsModel } from "../shared/asrs.js";
import type { Row } from "../shared/model.js";

interface Occupant {
  lot: string;
  barcode: string;
  previous: string;
  slot: number | null;
  placed: boolean;
}
export interface PoolState {
  allocations: Record<string, Occupant>;
  empty: string[];
}

// A load ID is a replenishment target for a SKU, never a tote barcode.
// Slot reservations include outgoing picks until confirmed empty removal.
export class TotePool {
  readonly state: PoolState;
  readonly plan: PutawayPlan;
  // Reservations are distinct from slots physically occupied by a tote.
  readonly placedByZone = new Map<string, number>();
  private occupied = new Map<number, AsrsLoad>();
  private rackLoads = new Map<string, Set<AsrsLoad>>();
  private candidates = new Map<string, number[]>();
  private static key(l: AsrsLoad) {
    return JSON.stringify([l.spec!.zone, l.sku, l.initial]);
  }

  constructor(
    readonly model: AsrsModel,
    saved?: PoolState,
  ) {
    this.plan = model.putaway!;
    this.state = saved ?? { allocations: Object.create(null), empty: [] };
    const barcodes = new Set(this.state.empty);
    if (barcodes.size !== this.state.empty.length)
      throw new Error("Duplicate empty tote barcode");
    for (const l of model.loads) {
      const spec = l.spec!;
      if (!saved)
        this.state.allocations[l.id] = {
          barcode: spec.barcode,
          lot: "OPENING",
          previous: "",
          slot: spec.original,
          placed: true,
        };
      const holder = this.get(l);
      if (holder.slot === null) {
        if (holder.placed || holder.barcode)
          throw new Error("Missing destination for occupied tote");
        continue;
      }
      const slot = this.plan.slots[holder.slot];
      if (
        !slot ||
        slot.zone !== spec.zone ||
        this.occupied.has(holder.slot) ||
        !holder.barcode ||
        barcodes.has(holder.barcode)
      )
        throw new Error("Invalid or duplicate tote allocation for " + l.id);
      barcodes.add(holder.barcode);
      this.occupy(l, holder.slot);
      if (holder.placed)
        this.placedByZone.set(slot.zone, (this.placedByZone.get(slot.zone) ?? 0) + 1);
    }
    if (saved && barcodes.size !== model.loads.length + model.cranes.length)
      throw new Error("Tote count mismatch on recovery");
    // Seed a finite set of physical spares. Thereafter only released barcodes
    // re-enter circulation. The spare pool never creates inventory.
    if (!saved)
      for (let i = 1; this.state.empty.length < model.cranes.length; i++) {
        const id = "SPARE_" + String(i).padStart(4, "0");
        if (!barcodes.has(id)) this.state.empty.push(id);
      }
  }
  private occupy(l: AsrsLoad, index: number) {
    const s = this.plan.slots[index];
    this.occupied.set(index, l);
    const loads = this.rackLoads.get(s.rack) ?? new Set<AsrsLoad>();
    loads.add(l);
    this.rackLoads.set(s.rack, loads);
    l.rack = s.rack;
    l.address = s.address;
    l.crane = s.crane;
    l.position = s.position;
  }
  get(l: AsrsLoad) {
    return this.state.allocations[l.id];
  }
  owns(l: AsrsLoad, id: string | undefined, barcode: string) {
    const h = this.get(l);
    return (
      h.slot !== null &&
      this.occupied.get(h.slot) === l &&
      h.barcode === barcode &&
      this.plan.slots[h.slot].id === id &&
      this.plan.slots[h.slot].crane === l.crane
    );
  }
  setPlaced(l: AsrsLoad, placed: boolean) {
    const holder = this.get(l);
    if (holder.placed === placed) return;
    const zone = l.spec!.zone;
    this.placedByZone.set(zone, (this.placedByZone.get(zone) ?? 0) + (placed ? 1 : -1));
    holder.placed = placed;
  }
  remove(l: AsrsLoad) {
    const h = this.get(l);
    if (h.slot === null || this.occupied.get(h.slot) !== l || !h.barcode)
      throw new Error("Unconfirmed tote owner");
    this.occupied.delete(h.slot);
    this.rackLoads.get(l.rack)!.delete(l);
    this.state.empty.push(h.barcode);
    h.previous = h.barcode;
    h.lot = "";
    h.barcode = "";
    h.slot = null;
    this.setPlaced(l, false);
  }
  private available(l: AsrsLoad, quantity: number) {
    const key = TotePool.key(l);
    if (!this.candidates.has(key)) {
      const indexes: number[] = [];
      this.plan.slots.forEach((s, i) => {
        if (compatible(this.plan, s, l.spec!, l.sku, l.initial / 1e6))
          indexes.push(i);
      });
      indexes.sort(
        (i, j) =>
          this.plan.slots[i].travel - this.plan.slots[j].travel ||
          this.plan.slots[i].address.localeCompare(this.plan.slots[j].address),
      );
      this.candidates.set(key, indexes);
    }
    // Include in-flight reservations, but only inspect racks with a free
    // compatible slot. Scanning every tote per exchange dominates long waves.
    return this.candidates.get(key)!.find((i) => {
      if (this.occupied.has(i)) return false;
      const s = this.plan.slots[i];
      let same = 0,
        kg = 0;
      for (const other of this.rackLoads.get(s.rack) ?? []) {
        if (other.sku === l.sku) same++;
        if (this.plan.rackLimit)
          kg +=
            (other.initial / 1e6) * other.spec!.requirements.max_item_weight;
      }
      return (
        same < this.plan.skuLimit &&
        (!this.plan.rackLimit ||
          kg + (quantity / 1e6) * l.spec!.requirements.max_item_weight <=
            this.plan.rackLimit + 1e-9)
      );
    });
  }
  reserve(l: AsrsLoad, quantity: number) {
    const h = this.get(l);
    if (h.slot !== null) throw new Error("Duplicate inbound reservation");
    const index = this.state.empty.findIndex((id) => id !== h.previous);
    if (index === -1) return false;
    const slot = this.available(l, quantity);
    if (slot === undefined) return false;
    h.barcode = this.state.empty.splice(index, 1)[0];
    h.slot = slot;
    this.occupy(l, slot);
    return true;
  }
  identity(l: AsrsLoad): Row {
    const h = this.get(l);
    return {
      lot: h.lot,
      tote_id: h.barcode,
      previous_tote_id: h.previous,
      zone_id: l.spec!.zone,
      mode: this.plan.zones[l.spec!.zone].mode,
      location_rule: locationRule(this.plan, l.spec!.zone),
      slot_id: h.slot === null ? "" : this.plan.slots[h.slot].id,
    };
  }
}
