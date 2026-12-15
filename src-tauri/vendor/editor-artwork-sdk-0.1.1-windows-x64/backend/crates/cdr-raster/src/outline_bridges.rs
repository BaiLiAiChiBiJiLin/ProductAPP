use geo::{
    Area, BoundingRect, Buffer, Closest, ClosestPoint, Euclidean, Length, Line, MultiPolygon,
    Point, Polygon, Rect, algorithm::bool_ops::unary_union,
};
use rstar::RTree;

struct Boundary<'a> {
    polygon: &'a Polygon<f64>,
    bounds: Rect<f64>,
    edges: RTree<Line<f64>>,
}

impl<'a> Boundary<'a> {
    fn new(polygon: &'a Polygon<f64>) -> Option<Self> {
        let edges: Vec<_> = polygon
            .exterior()
            .lines()
            .filter(|edge| edge.start != edge.end)
            .collect();
        Some(Self {
            polygon,
            bounds: polygon.bounding_rect()?,
            edges: RTree::bulk_load(edges),
        })
    }

    fn links_to(&self, other: &Self) -> impl Iterator<Item = Line<f64>> {
        self.polygon.exterior().0.iter().filter_map(|&coord| {
            let point = Point::from(coord);
            let edge = other.edges.nearest_neighbor(&point)?;
            match edge.closest_point(&point) {
                Closest::SinglePoint(point) | Closest::Intersection(point) => {
                    Some(Line::new(coord, point.0))
                }
                Closest::Indeterminate => None,
            }
        })
    }

    fn distance_lower_bound(&self, other: &Self) -> f64 {
        let a = self.bounds;
        let b = other.bounds;
        let x = (a.min().x - b.max().x).max(b.min().x - a.max().x).max(0.0);
        let y = (a.min().y - b.max().y).max(b.min().y - a.max().y).max(0.0);
        x.hypot(y)
    }
}

pub(super) fn join(outline: MultiPolygon<f64>, bridge_width_mm: f64) -> MultiPolygon<f64> {
    if bridge_width_mm <= 0.0 || outline.0.len() < 2 {
        return outline;
    }

    let mut boundaries: Vec<_> = outline.0.iter().filter_map(Boundary::new).collect();
    let Some((body, _)) = boundaries.iter().enumerate().max_by(|(_, a), (_, b)| {
        a.polygon
            .unsigned_area()
            .total_cmp(&b.polygon.unsigned_area())
    }) else {
        return outline;
    };
    let mut current = boundaries.swap_remove(body);
    let mut nearest = vec![None::<(f64, Line<f64>)>; boundaries.len()];
    let mut bridges = Vec::with_capacity(boundaries.len());
    let radius = bridge_width_mm / 2.0;

    // Grow a minimum spanning tree from the main body. Each new piece attaches
    // to the nearest joined piece, so nearby fragments can share one route back.
    while !boundaries.is_empty() {
        for (other, best) in boundaries.iter().zip(&mut nearest) {
            if best.is_some_and(|(distance, _)| current.distance_lower_bound(other) >= distance) {
                continue;
            }
            // Disjoint polygon edges are closest at a vertex of one of the two rings.
            for line in current.links_to(other).chain(other.links_to(&current)) {
                let distance = Euclidean.length(&line);
                if best.is_none_or(|(previous, _)| distance < previous) {
                    *best = Some((distance, line));
                }
            }
        }

        let Some((index, (_, line))) = nearest
            .iter()
            .enumerate()
            .filter_map(|(index, candidate)| candidate.map(|link| (index, link)))
            .min_by(|(_, a), (_, b)| a.0.total_cmp(&b.0))
        else {
            break;
        };
        bridges.extend(line.buffer(radius).0);
        current = boundaries.swap_remove(index);
        nearest.swap_remove(index);
    }

    unary_union(outline.0.iter().chain(&bridges))
}
