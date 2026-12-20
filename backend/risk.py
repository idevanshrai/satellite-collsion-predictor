"""Close-approach categories and TLE accuracy context.

These are display categories based on miss distance only. They are not a
collision probability: operators compute probability of collision (Pc) from
position covariance, which public TLEs do not include. The frontend fetches
this vocabulary from /meta so both sides always agree.
"""

CATEGORIES = (
    {
        "key": "very_close",
        "label": "Very close",
        "max_km": 1.0,
        "description": (
            "Predicted miss distance under 1 km. This is within typical TLE "
            "position error, so the true miss could be much smaller or larger. "
            "An operator would get higher-accuracy data and compute a collision probability."
        ),
    },
    {
        "key": "close",
        "label": "Close",
        "max_km": 5.0,
        "description": (
            "Predicted miss distance from 1 to 5 km, comparable to TLE position "
            "error. Worth a closer look with better data."
        ),
    },
    {
        "key": "near",
        "label": "Near",
        "max_km": 25.0,
        "description": "Predicted miss distance from 5 to 25 km.",
    },
    {
        "key": "distant",
        "label": "Distant",
        "max_km": None,
        "description": "Predicted miss distance of 25 km or more.",
    },
)

# Element-set age (days) at which we flag reduced accuracy.
AGING_DAYS = 3.0
STALE_DAYS = 7.0

ACCURACY_NOTE = (
    "Positions come from public TLEs propagated with SGP4. Their error is "
    "typically around a kilometre at the TLE epoch and grows by a few "
    "kilometres per day after it, so miss distances are screening estimates, "
    "not collision probabilities."
)


def categorize(miss_km):
    for cat in CATEGORIES:
        if cat["max_km"] is None or miss_km < cat["max_km"]:
            return dict(cat)
    raise AssertionError("unreachable: last category has no upper bound")


def tle_age_days(epoch, at):
    """Days from the TLE epoch to `at` (negative if `at` is before the epoch)."""
    return (at - epoch).total_seconds() / 86400.0


def freshness(age_days):
    age = abs(age_days)
    if age < AGING_DAYS:
        return "fresh"
    if age < STALE_DAYS:
        return "aging"
    return "stale"


def accuracy_note(max_age_days):
    """The general accuracy note, plus a warning when an element set is old."""
    note = ACCURACY_NOTE
    age = abs(max_age_days)
    if age >= AGING_DAYS:
        note += (f" The older element set used here is {age:.1f} days from its "
                 "epoch, so treat this result as indicative only.")
    return note
