use std::{env, fs, io, path::PathBuf};

use editor_artwork_sdk::{
    Compression, Converter, GeometryParams, WhiteInkParams, generate_white_ink, prepare_png,
    process_geometry,
};

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<_> = env::args_os().skip(1).collect();
    let [converter, input, output] = args.as_slice() else {
        return Err(
            io::Error::other("usage: process <converter> <artwork> <output-directory>").into(),
        );
    };
    let prepared = prepare_png(
        Converter::new(PathBuf::from(converter)).normalize_path(input)?,
        Compression::Lossless,
    );
    let (width, height) = prepared.dimensions();
    let params = GeometryParams {
        mode: "outline_and_holes".into(),
        outline_shape: "customize".into(),
        width_mm: Some(60.0),
        height_mm: Some(60.0 * f64::from(height) / f64::from(width)),
        stroke_color: Some("#FF0000".into()),
        stroke_width_mm: Some(0.076),
        hole_diameter_mm: Some(3.5),
        ..Default::default()
    };
    let result = process_geometry(&prepared, &params)?;
    let mask = generate_white_ink(&prepared, None, result.artwork, &WhiteInkParams::default())?;
    let output = PathBuf::from(output);
    fs::create_dir_all(&output)?;
    fs::write(output.join("artwork.png"), prepared.bytes())?;
    fs::write(output.join("cutline.svg"), result.svg)?;
    if let Some(mask) = mask {
        fs::write(output.join("white-ink-base.png"), &mask.base_png)?;
        fs::write(
            output.join("white-ink-contracted.png"),
            mask.contracted_png(),
        )?;
    }
    Ok(())
}
