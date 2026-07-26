"""Hermetic checks for the category / location helpers in photos_reader.py.

Run by test/python-category-location.test.ts. The pyfakes directory supplies
stand-ins for the macOS-only imports (osxphotos, bitmath) so photos_reader
loads anywhere; everything exercised here is pure Python over data structures,
so a small hand-rolled db stand-in is a faithful input.

Exits 0 on success, 1 with a failure list otherwise.
"""

import importlib.util
import os
import sys
import types

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "pyfakes"))

READER = os.path.join(HERE, "..", "..", "src", "utils", "photos_reader.py")
spec = importlib.util.spec_from_file_location("photos_reader", READER)
pr = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pr)

failures = []


def check(name, cond, detail=""):
    status = "  ok  " if cond else "  FAIL"
    line = f"{status}  {name}"
    if not cond and detail:
        line += f"  -- {detail}"
    print(line)
    if not cond:
        failures.append(name)


class FakeDB:
    """Exposes only what _library_labels reads."""

    def __init__(self, labels):
        self.labels_as_dict = labels


# A vocabulary shaped like a real Photos library: fine-grained labels only,
# with no parent-category entries — the exact reason categories are needed.
VOCAB = {
    "Pizza": 40, "Dessert": 25, "Food": 120, "Fast Food": 8, "Seafood": 12,
    "Restaurant": 30, "Cappuccino": 5, "Wine": 18, "Dog": 200, "Cat": 90,
    "Beach": 60, "Sky": 300, "Street Art": 7, "Heart": 15, "Cart": 3,
    "Sushi": 9, "Jack-o'-lantern": 4, "Mountain": 45, "Skyscraper": 22,
}
db = FakeDB(VOCAB)

print("\n== category resolution ==")
labels, rep = pr._resolve_categories(db, ["food"])
check("curated seeds resolve", {"Food", "Pizza", "Dessert", "Restaurant"} <= set(labels), labels)
check("substring pass catches non-seeded labels", {"Fast Food", "Seafood"} <= set(labels), labels)
check("unrelated labels excluded", "Dog" not in labels and "Sky" not in labels, labels)
check("dead seeds never reach the query", all(x in VOCAB for x in labels), labels)
check("curated flag set", rep["categories"][0]["curated"] is True)
check("labels ordered by photo count", labels[0] == "Food", labels[:3])
check("report counts the vocabulary", rep["vocabularySize"] == len(VOCAB))

labels, rep = pr._resolve_categories(db, ["sushi"])
check("uncurated category works via substring", labels == ["Sushi"], labels)
check("uncurated flagged not-curated", rep["categories"][0]["curated"] is False)

labels, _ = pr._resolve_categories(db, ["art"])
check("word boundary matches 'Street Art'", "Street Art" in labels, labels)
check("word boundary rejects 'Heart'/'Cart'", not {"Heart", "Cart"} & set(labels), labels)
check("'sky' does not swallow 'Skyscraper'",
      "Skyscraper" not in pr._resolve_categories(db, ["sky"])[0])

labels, rep = pr._resolve_categories(db, ["nonexistentthing"])
check("unknown category resolves to nothing", labels == [], labels)
check("unknown category is reported, not silent", rep["unmatchedCategories"] == ["nonexistentthing"])

labels, _ = pr._resolve_categories(db, ["food", "pets"])
check("multiple categories union", "Pizza" in labels and "Dog" in labels, labels)
check("union dedupes", len(labels) == len(set(labels)))

check("punctuation-insensitive seed match",
      "Jack-o'-lantern" in pr._resolve_categories(db, ["holidays"])[0])
check("case/whitespace insensitive", "Pizza" in pr._resolve_categories(db, ["  FOOD  "])[0])
check("empty category string is ignored", pr._resolve_categories(db, ["   "])[0] == [])

print("\n== vocabulary access ==")
check("falls back to .labels when no *_as_dict",
      pr._library_labels(types.SimpleNamespace(labels=["Alpha", "Beta"])) == {"Alpha": 0, "Beta": 0})
check("library with no labels yields empty vocabulary",
      pr._library_labels(types.SimpleNamespace()) == {})

print("\n== location clustering ==")
# Two Chicago venues ~1.5 km apart, each with a few metres of GPS jitter.
venue_a = [(41.8925, -87.6244), (41.8926, -87.6243), (41.8924, -87.6245)]
venue_b = [(41.8790, -87.6280), (41.8791, -87.6279)]

cl = pr._cluster_locations(venue_a + venue_b, 0.15)
check("distinct venues stay distinct", len(cl) == 2, cl)
check("clusters sorted by member count", cl[0]["sourceCount"] == 3, cl)
check("centroid lands on the venue", abs(cl[0]["latitude"] - 41.8925) < 0.001, cl[0])
check("intra-venue spread is small", cl[0]["spreadKm"] < 0.05, cl[0])
check("wide radius merges venues", len(pr._cluster_locations(venue_a + venue_b, 5.0)) == 1)
check("single point -> one zero-spread cluster",
      pr._cluster_locations([(41.0, -87.0)], 0.15)
      == [{"latitude": 41.0, "longitude": -87.0, "sourceCount": 1, "spreadKm": 0.0}])
check("empty input -> no clusters", pr._cluster_locations([], 0.15) == [])
check("single-linkage chains transitively",
      len(pr._cluster_locations([(0.0, 0.0), (0.0, 0.0009), (0.0, 0.0018)], 0.15)) == 1)

print("\n== antimeridian / pole correctness ==")
# Averaging degrees would put this centroid at longitude ~0 — the opposite
# side of the planet from both inputs.
lat, lon = pr._vector_centroid([(0.0, 179.9), (0.0, -179.9)])
check("centroid stays on the date line", abs(abs(lon) - 180.0) < 0.2, f"lon={lon}")
check("centroid latitude correct", abs(lat) < 1e-6, f"lat={lat}")
check("date-line neighbours cluster together",
      len(pr._cluster_locations([(0.0, 179.99), (0.0, -179.99)], 5.0)) == 1)

print("\n== haversine sanity ==")
check("1 degree of latitude ~= 111.19 km", abs(pr._haversine_km(0, 0, 1, 0) - 111.19) < 0.2)
check("identical points -> 0 km", pr._haversine_km(41.9, -87.6, 41.9, -87.6) == 0.0)

print("\n== defaults ==")
check("default near-photos radius is 150 m", pr.DEFAULT_NEAR_PHOTOS_RADIUS_KM == 0.15)
check("curated taxonomy is non-trivial", len(pr.CATEGORY_LABELS) >= 20)
check("every curated category has seeds", all(v for v in pr.CATEGORY_LABELS.values()))
check("curated category keys are already normalized",
      all(k == pr._normalize_label(k) for k in pr.CATEGORY_LABELS))

print("")
if failures:
    print(f"{len(failures)} FAILURE(S): {failures}")
    sys.exit(1)
print("ALL PASS")
