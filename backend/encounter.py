"""Encounter geometry at the time of closest approach, and a collision-probability bound.

RIC frame (also called RSW / radial, in-track, cross-track), centred on the primary:
    R: radial, along the primary's position vector (up)
    C: cross-track, along the orbit normal r x v
    I: in-track, C x R (roughly the direction of motion)
Operators quote miss distances in this frame because position errors are very
different along each axis (largest in-track).

Encounter plane (B-plane): the plane through the primary perpendicular to the
relative velocity. At TCA the miss vector lies in this plane, which is where
conjunction probability is evaluated.

Maximum collision probability: without covariance (TLEs have none) a true Pc
cannot be computed. What can be computed is an upper bound: assume the
combined position uncertainty is a spherical Gaussian of unknown size sigma,
and find the sigma that maximises Pc. For a hard-body radius R much smaller
than the miss distance d this tends to R^2 / (e d^2) (Alfano 2005). The value
is a worst case, not a prediction.
"""
import math

import numpy as np
from scipy.optimize import minimize_scalar
from scipy.stats import ncx2

from predictor import TimeBase, propagate

DEFAULT_HARD_BODY_RADIUS_M = 10.0


def unit(v):
    v = np.asarray(v, dtype=float)
    n = np.linalg.norm(v)
    if n == 0:
        raise ValueError("zero-length vector")
    return v / n


def ric_basis(r, v):
    """Rows are the R, I, C unit vectors of the frame attached to state (r, v)."""
    R = unit(r)
    C = unit(np.cross(r, v))
    I = np.cross(C, R)
    return np.vstack([R, I, C])


def bplane_basis(r1, v1, v2):
    """Rows are (x, y, z): z along the relative velocity; x is the primary's
    radial direction projected into the encounter plane; y = z cross x."""
    z = unit(np.asarray(v2) - np.asarray(v1))
    radial = unit(r1)
    x = radial - np.dot(radial, z) * z
    if np.linalg.norm(x) < 1e-9:  # relative velocity along the radial: pick any perpendicular
        x = np.cross(z, [0.0, 0.0, 1.0])
    x = unit(x)
    y = np.cross(z, x)
    return np.vstack([x, y, z])


def encounter_geometry(r1, v1, r2, v2):
    """Miss vector (secondary minus primary) in the RIC frame and in the encounter plane."""
    miss = np.asarray(r2, dtype=float) - np.asarray(r1, dtype=float)
    ric = ric_basis(r1, v1) @ miss
    bp = bplane_basis(r1, v1, v2) @ miss
    return {
        "ric_km": {"radial": float(ric[0]), "in_track": float(ric[1]), "cross_track": float(ric[2])},
        "bplane_km": {"x": float(bp[0]), "y": float(bp[1]), "out_of_plane": float(bp[2])},
    }


def pc_spherical(miss_km, sigma_km, radius_km):
    """Probability that a 2D isotropic Gaussian (std sigma) centred at distance
    `miss` from the origin falls inside a circle of radius `radius` around the
    origin. Exact: the squared distance / sigma^2 is non-central chi-square
    with 2 degrees of freedom."""
    return float(ncx2.cdf((radius_km / sigma_km) ** 2, df=2, nc=(miss_km / sigma_km) ** 2))


def max_collision_probability(miss_km, radius_km):
    """(Pc_max, sigma at which it occurs) over all spherical covariances."""
    if miss_km <= 0:
        return 1.0, 0.0
    # Search log(sigma) over a wide bracket around the miss distance.
    res = minimize_scalar(lambda ls: -pc_spherical(miss_km, math.exp(ls), radius_km),
                          bounds=(math.log(miss_km * 1e-3), math.log(miss_km * 1e3)),
                          method="bounded", options={"xatol": 1e-6})
    return float(-res.fun), float(math.exp(res.x))


def relative_track(sat1, sat2, tca, r1, v1, miss_km, rel_speed_km_s, samples=241):
    """Secondary's position relative to the primary, in the primary's RIC frame
    at TCA, over a short window around TCA (for the close-up view).

    The window spans about 20 miss distances of relative motion, between 4 s
    and 120 s, so the curve is framed whatever the geometry.
    """
    half = min(60.0, max(2.0, 10 * max(miss_km, 0.05) / max(rel_speed_km_s, 1e-3)))
    base = TimeBase(tca)
    t = np.linspace(-half, half, samples)
    ra, _ = propagate(sat1, base, t, "primary")
    rb, _ = propagate(sat2, base, t, "secondary")
    ric = (ric_basis(r1, v1) @ (rb - ra).T).T
    return {
        "t_s": [round(float(x), 3) for x in t],
        "ric_km": [[round(float(c), 4) for c in row] for row in ric],
    }


def analyse(result, sat1, sat2, radius_m=DEFAULT_HARD_BODY_RADIUS_M):
    """Everything the encounter view needs, from a ClosestApproach result."""
    geo = encounter_geometry(result.r1_tca, result.v1_tca, result.r2_tca, result.v2_tca)
    pc_max, sigma = max_collision_probability(result.miss_distance_km, radius_m / 1000.0)
    return {
        **geo,
        "hard_body_radius_m": radius_m,
        "pc_max": pc_max,
        "pc_max_sigma_km": sigma,
        "relative_track": relative_track(sat1, sat2, result.tca, result.r1_tca, result.v1_tca,
                                         result.miss_distance_km, result.relative_speed_km_s),
    }
