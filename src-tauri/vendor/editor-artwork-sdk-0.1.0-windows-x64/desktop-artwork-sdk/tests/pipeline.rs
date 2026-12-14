use editor_artwork_sdk::{
    ArtworkFormat, Compression, Converter, GeometryParams, Hole, HoleKind, PreparedPng,
    WhiteInkParams, generate_white_ink, prepare_png, process_geometry,
};
use image::{ImageEncoder, RgbaImage, codecs::png::PngEncoder};

fn artwork(color: [u8; 4]) -> Vec<u8> {
    let mut image = RgbaImage::new(100, 100);
    for (_, _, pixel) in image
        .enumerate_pixels_mut()
        .filter(|(x, y, _)| (10..90).contains(x) && (10..90).contains(y))
    {
        *pixel = image::Rgba(color);
    }
    let mut encoded = Vec::new();
    PngEncoder::new_with_quality(
        &mut encoded,
        image::codecs::png::CompressionType::Uncompressed,
        image::codecs::png::FilterType::NoFilter,
    )
    .write_image(image.as_raw(), 100, 100, image::ExtendedColorType::Rgba8)
    .unwrap();
    encoded
}

fn prepared(bytes: Vec<u8>) -> PreparedPng {
    let png = Converter::new("unused-for-png")
        .normalize(bytes, ArtworkFormat::Png)
        .unwrap();
    prepare_png(png, Compression::Lossless)
}

fn params(mode: &str) -> GeometryParams {
    GeometryParams {
        mode: mode.into(),
        outline_shape: "customize".into(),
        width_mm: Some(40.0),
        height_mm: Some(40.0),
        stroke_width_mm: Some(0.25),
        stroke_color: Some("#113399".into()),
        ..Default::default()
    }
}

fn path_data(svg: &str) -> &str {
    svg.split_once("id=\"cutline\" d=\"")
        .unwrap()
        .1
        .split('"')
        .next()
        .unwrap()
}

#[test]
fn compression_keeps_pixels_and_metadata() {
    let mut source = artwork([23, 45, 67, 128]);
    let body = b"tEXtAuthor\0Editor SDK";
    let mut chunk = (body.len() as u32 - 4).to_be_bytes().to_vec();
    chunk.extend_from_slice(body);
    chunk.extend_from_slice(&crc32fast::hash(body).to_be_bytes());
    source.splice(33..33, chunk);

    let output = prepared(source.clone());
    assert!(output.was_compressed());
    assert!(output.bytes().len() < source.len());
    assert!(
        output
            .bytes()
            .windows(body.len())
            .any(|bytes| bytes == body)
    );
    assert_eq!(
        image::load_from_memory(&source).unwrap().into_rgba8(),
        image::load_from_memory(output.bytes())
            .unwrap()
            .into_rgba8()
    );
}

#[test]
fn geometry_honors_outline_hole_and_standee_params() {
    let input = prepared(artwork([110, 60, 20, 255]));
    let outline = process_geometry(&input, &params("outline")).unwrap();
    assert!(
        outline
            .svg
            .contains("stroke=\"#113399\" stroke-width=\"0.25\"")
    );
    assert!(outline.svg.contains("xlink:href=\"data:image/png;base64,"));
    assert_eq!(outline.artwork.width_mm, 40.0);

    let mut holes = params("outline_and_holes");
    holes.holes.push(Hole {
        kind: HoleKind::Round,
        x: 17.0,
        y: 5.0,
        diameter_mm: 3.75,
        edge_clearance_mm: 1.5,
        width_mm: 0.0,
        height_mm: 0.0,
        step_height_mm: 4.0,
    });
    let first_hole = process_geometry(&input, &holes).unwrap();
    let (preview, placement) = editor_artwork_sdk::preview_geometry(&input, &holes).unwrap();
    assert!(!preview.contains("data:image/png;base64,"));
    assert_eq!(placement, first_hole.artwork);
    assert_eq!(path_data(&preview), path_data(&first_hole.svg));
    assert_ne!(path_data(&outline.svg), path_data(&first_hole.svg));
    assert!(first_hole.svg.contains("\"diameter_mm\":3.75"));
    holes.holes[0].x += 5.0;
    assert_ne!(
        path_data(&first_hole.svg),
        path_data(&process_geometry(&input, &holes).unwrap().svg)
    );

    let mut standee = params("outline_and_standee");
    standee.standee_width_mm = Some(12.0);
    standee.standee_height_mm = Some(9.0);
    standee.standee_step_height_mm = Some(3.0);
    let first_standee = process_geometry(&input, &standee).unwrap();
    assert_ne!(path_data(&outline.svg), path_data(&first_standee.svg));
    assert!(first_standee.svg.contains("\"step_height_mm\":3.0"));
    standee.standee_width_mm = Some(20.0);
    assert_ne!(
        path_data(&first_standee.svg),
        path_data(&process_geometry(&input, &standee).unwrap().svg)
    );
}

#[test]
fn white_ink_uses_finished_artwork_size_and_custom_alpha() {
    let input = prepared(artwork([110, 60, 20, 255]));
    let mask = prepared(artwork([0, 0, 0, 150]));
    let mut geometry = params("outline");
    geometry.target_width_mm = Some(60.0);
    geometry.target_height_mm = Some(60.0);
    let output = process_geometry(&input, &geometry).unwrap();
    assert!(output.artwork.width_mm > 40.0);
    let ink = WhiteInkParams {
        contract_mm: 1.0,
        export_opacity: 0.5,
        ..Default::default()
    };
    let result = generate_white_ink(&input, Some(&mask), output.artwork, &ink)
        .unwrap()
        .unwrap();
    assert_eq!(result.artwork, output.artwork);
    assert_eq!(result.export_opacity, 0.5);
    let base = image::load_from_memory(&result.base_png)
        .unwrap()
        .into_rgba8();
    let contracted = image::load_from_memory(result.contracted_png())
        .unwrap()
        .into_rgba8();
    assert_eq!(base.get_pixel(10, 10).0, [255, 255, 255, 150]);
    assert_eq!(contracted.get_pixel(10, 10).0[3], 0);
    assert_eq!(contracted.get_pixel(50, 50).0[3], 150);
    assert!(generate_white_ink(&input, Some(&input), output.artwork, &ink).is_err());
    let disabled = WhiteInkParams {
        enabled: false,
        ..ink
    };
    assert!(
        generate_white_ink(&input, None, output.artwork, &disabled)
            .unwrap()
            .is_none()
    );
}
