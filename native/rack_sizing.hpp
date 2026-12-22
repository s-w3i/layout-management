#pragma once
#include "model.hpp"
#include <bitset>

namespace layout {
// Stock sizing uses full, interchangeable racks and the fixed footprint
// chosen for each load. A heavy load must start on the second shelf.
struct Box {
  int l, s;
  double weight;
  int sku;
  bool heavy;
  int area() const { return l * s; }
};

struct RackCount {
  int lower = 0, upper = 0;
  bool possible = true;
  bool exact() const { return possible && lower == upper; }
  void add(const RackCount &part) {
    lower += part.lower;
    upper += part.upper;
    possible = possible && part.possible;
  }
  void write(json &out) const {
    out["minimum_proven"] = exact();
    out["rack_lower_bound"] = possible ? json(lower) : json(nullptr);
    out["required_racks"] = possible ? json(upper) : json(nullptr);
  }
};

struct StockPacking {
  int levels, slots, same_limit;
  double maximum;
  // A shared search budget keeps interactive requests bounded. Exhaustion
  // yields the proven bounds, never a claim that a trial was infeasible.
  int remaining = 1500000;
  using Mask = std::bitset<256>;
  struct Rack {
    Mask occupied;
    double weight = 0;
    std::map<int, int> skuCells;
    bool fits(const Box &b, int limit, double maximum) const {
      auto it = skuCells.find(b.sku);
      return weight + b.weight <= maximum + 1e-9 &&
             (it == skuCells.end() || it->second + b.area() <= limit);
    }
  };
  RackCount count(std::vector<Box> loads) {
    if (loads.empty())
      return {};
    int capacity = levels * slots, anchor = std::min(2, levels) - 1;
    int area = 0, heavyWidth = 0, lower = 1;
    long double weight = 0;
    std::map<int, int> perSku;
    std::vector<int> weightBins(capacity + 1);
    bool simple = true;
    auto ceilDiv = [](int n, int d) { return (n + d - 1) / d; };
    for (const auto &b : loads) {
      if (b.l + (b.heavy ? anchor : 0) > levels || b.s > slots ||
          b.area() > same_limit || b.weight > maximum + 1e-9)
        return {0, 0, false};
      area += b.area();
      weight += b.weight;
      if (std::isfinite(maximum) && b.weight > 0) {
        int limit = std::min<double>(capacity, (maximum + 1e-9) / b.weight);
        ++weightBins[std::max(1, limit)];
      }
      if (b.heavy)
        heavyWidth += b.s;
      int n = ++perSku[b.sku];
      // Identical, axis-aligned footprints can use at most this many
      // disjoint positions in a rack, even if other SKUs are absent.
      int positions = (b.heavy ? 1 : levels / b.l) * (slots / b.s);
      lower = std::max(lower,
                       ceilDiv(n, std::min(positions, same_limit / b.area())));
      simple = simple && b.area() == 1 && b.weight * capacity <= maximum;
    }
    lower =
        std::max({lower, ceilDiv(area, capacity), ceilDiv(heavyWidth, slots)});
    if (std::isfinite(maximum))
      lower = std::max(lower, int(std::ceil(weight / (maximum + 1e-9))));
    // If at most k copies of the lightest load in a set fit, its heavier
    // members cannot share a rack more than k at a time either.
    for (int k = 1; k <= capacity; ++k) {
      weightBins[k] += weightBins[k - 1];
      lower = std::max(lower, ceilDiv(weightBins[k], k));
    }
    // Constructive proof: distribute each SKU in order round-robin over
    // the racks, heavy SKUs first, without resetting the cursor. Each rack
    // gets at most ceil(total/N), ceil(heavy/N) and ceil(each SKU/N).
    if (simple)
      return {lower, lower};
    std::stable_sort(loads.begin(), loads.end(),
                     [](const Box &a, const Box &b) {
                       return std::tuple{a.heavy, a.area(), a.weight} >
                              std::tuple{b.heavy, b.area(), b.weight};
                     });
    std::map<std::tuple<int, int, bool>, std::vector<Mask>> patterns;
    auto options = [&](const Box &b) -> const std::vector<Mask> & {
      auto &out = patterns[{b.l, b.s, b.heavy}];
      if (out.empty()) {
        for (int l = b.heavy ? anchor : 0; l + b.l <= levels; ++l) {
          for (int s = 0; s + b.s <= slots; ++s) {
            Mask mask;
            for (int y = 0; y < b.l; ++y)
              for (int x = 0; x < b.s; ++x)
                mask.set((l + y) * slots + s + x);
            out.push_back(mask);
          }
          if (b.heavy)
            break;
        }
      }
      return out;
    };
    // Construct an actual packing for the upper bound. For very large
    // batches keep a rolling set of racks open.
    std::vector<Rack> bins;
    for (const auto &b : loads) {
      const auto &choices = options(b);
      auto first = bins.size() > 256 ? bins.size() - 256 : 0;
      bool placed = false;
      for (size_t i = first; i < bins.size(); ++i) {
        auto &r = bins[i];
        if (r.occupied.count() + b.area() > size_t(capacity) ||
            !r.fits(b, same_limit, maximum))
          continue;
        auto m = std::find_if(choices.begin(), choices.end(), [&](auto &mask) {
          return (mask & r.occupied).none();
        });
        if (m == choices.end())
          continue;
        r.occupied |= *m;
        r.weight += b.weight;
        r.skuCells[b.sku] += b.area();
        placed = true;
        break;
      }
      if (!placed)
        bins.push_back({choices.front(), b.weight, {{b.sku, b.area()}}});
    }
    int upper = int(bins.size());
    if (lower == upper || loads.size() > 256 || remaining <= 0)
      return {lower, upper};
    // Search only counts smaller than the feasible packing. Skip symmetries
    // for empty racks and for unrestricted one-cell loads.
    std::function<bool(size_t)> search = [&](size_t i) {
      if (i == loads.size())
        return true;
      const auto &b = loads[i];
      for (auto &rack : bins) {
        if (--remaining <= 0)
          return false;
        if (!rack.fits(b, same_limit, maximum))
          continue;
        for (const auto &mask : options(b)) {
          if (--remaining <= 0)
            return false;
          if ((rack.occupied & mask).any())
            continue;
          double saved = rack.weight;
          rack.occupied |= mask;
          rack.weight += b.weight;
          rack.skuCells[b.sku] += b.area();
          if (search(i + 1))
            return true;
          rack.occupied ^= mask;
          rack.weight = saved;
          if ((rack.skuCells[b.sku] -= b.area()) == 0)
            rack.skuCells.erase(b.sku);
          if (b.area() == 1 && !b.heavy)
            break;
        }
        if (rack.occupied.none())
          break;
      }
      return false;
    };
    while (lower < upper && remaining > 0) {
      bins.assign(lower, Rack{});
      if (search(0))
        return {lower, lower};
      if (remaining > 0)
        ++lower;
    }
    return {lower, upper};
  }
};
} // namespace layout
