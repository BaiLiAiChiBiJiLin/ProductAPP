use cdr_processing::{Hole, HoleKind, Request};
use cdr_raster::AlphaMask;

fn main() {
    let width = 96;
    let height = 120;
    // Transparent edges, a deep bottom notch and antialiased pixels.
    let alpha: Vec<u8> = (0..height)
        .flat_map(|y| {
            (0..width).map(move |x| {
                if x < 10 || x > 86 || y < 12 || y > 108 || (x > 35 && x < 61 && y > 72) {
                    0
                } else if x == 10 || x == 86 {
                    155
                } else {
                    255
                }
            })
        })
        .collect();
    let mut cases = Vec::new();
    for (label, offset, shape, mode, target) in [
        ("outline", 2.0, "customize", "outline", false),
        ("zero", 0.0, "customize", "outline", false),
        ("inset", -0.5, "customize", "outline", false),
        ("default-bridge", 2.0, "customize", "outline", true),
        ("disabled-bridge", 2.0, "customize", "outline", true),
        ("hole", 2.0, "customize", "outline_and_holes", false),
        ("fitted-hole", 2.0, "customize", "outline_and_holes", true),
        ("zero-hole", 2.0, "customize", "outline_and_holes", true),
        (
            "standee-gap",
            2.0,
            "customize",
            "outline_and_standee",
            false,
        ),
        (
            "fitted-standee",
            2.0,
            "customize",
            "outline_and_standee",
            true,
        ),
        ("circle", 2.0, "circle", "outline_and_holes", true),
        ("heart", 1.0, "heart", "outline_and_standee", false),
        ("moved-holes", 2.0, "customize", "outline_and_holes", true),
    ] {
        let mut request = Request {
            mode: mode.into(),
            outline_shape: shape.into(),
            width_mm: Some(48.0),
            height_mm: Some(60.0),
            outline_offset_mm: Some(offset),
            alpha_threshold: Some(127),
            smoothing_mm: Some(0.02),
            tool_diameter_mm: Some(2.0),
            stroke_width_mm: Some(0.15),
            stroke_color: Some("#FF0000".into()),
            hole_diameter_mm: Some(if label == "zero-hole" { 0.0 } else { 3.5 }),
            hole_edge_clearance_mm: Some(2.0),
            standee_width_mm: Some(13.0),
            standee_height_mm: Some(2.0),
            standee_step_height_mm: Some(4.0),
            ..Request::default()
        };
        if target {
            request.target_width_mm = Some(63.5);
            request.target_height_mm = Some(63.5);
        }
        if label == "moved-holes" {
            for x in [15.0, 30.0] {
                request.holes.push(Hole {
                    kind: HoleKind::Round,
                    x,
                    y: 5.0,
                    diameter_mm: 3.5,
                    width_mm: 0.0,
                    height_mm: 0.0,
                    step_height_mm: 4.0,
                    edge_clearance_mm: 2.0,
                });
            }
        }
        let mut case_alpha = alpha.clone();
        if matches!(label, "default-bridge" | "disabled-bridge") {
            request.tool_diameter_mm = Some(3.0);
            request.bridge_width_mm = (label == "disabled-bridge").then_some(0.0);
            // Place an island in the bottom notch, beyond the tool's closing distance.
            for y in 73..109 {
                case_alpha[y * width + 25..y * width + 73].fill(0);
            }
            for y in 90..105 {
                for x in 44..53 {
                    case_alpha[y * width + x] = 255;
                }
            }
        }
        let mask = AlphaMask::try_new(width as u32, height as u32, case_alpha.clone()).unwrap();
        let svg = cdr_processing::process::process(&request, &mask).unwrap();
        cases.push(serde_json::json!({"label":label,"request":request,"width":width,"height":height,"alpha":case_alpha,"svg":svg}));
    }
    println!("{}", serde_json::to_string(&cases).unwrap());
}
