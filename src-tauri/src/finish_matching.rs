//! One compact catalog index shared by every batch; SVG/image data is never copied.
use crate::assets::Asset;
use std::{
    collections::HashMap,
    fs,
    path::PathBuf,
    sync::{Mutex, OnceLock},
    time::SystemTime,
};
#[derive(Clone, PartialEq, Eq)]
pub(super) enum Catalog {
    File(PathBuf),
    #[cfg(feature = "schematic-host")]
    Embedded,
}

impl Catalog {
    pub(super) fn records(&self) -> Result<Vec<super::FinishCacheRecord>, String> {
        match self {
            Self::File(path) => serde_json::from_reader(std::io::BufReader::new(
                fs::File::open(path).map_err(|e| format!("工艺缓存读取失败：{e}"))?,
            )),
            #[cfg(feature = "schematic-host")]
            Self::Embedded => serde_json::from_str(include_str!("../../printflow-data/cache/finish.json")),
        }
        .map_err(|e| format!("工艺缓存解析失败：{e}"))
    }

    fn modified(&self) -> Result<Option<SystemTime>, String> {
        match self {
            Self::File(path) => Ok(fs::metadata(path)
                .map_err(|e| format!("工艺缓存读取失败：{e}"))?
                .modified()
                .ok()),
            #[cfg(feature = "schematic-host")]
            Self::Embedded => Ok(None),
        }
    }
}

type Cache = Option<(Catalog, Option<SystemTime>, HashMap<String, String>)>;
static CACHE: OnceLock<Mutex<Cache>> = OnceLock::new();
pub fn invalidate() {
    if let Some(cache) = CACHE.get() {
        if let Ok(mut cache) = cache.lock() {
            *cache = None;
        }
    }
}
fn key(value: &str) -> String {
    value
        .chars()
        .filter(|c| !c.is_whitespace() && *c != '_' && *c != '-')
        .flat_map(char::to_lowercase)
        .collect()
}
fn excluded(name: &str) -> bool {
    let name = key(name);
    matches!(
        name.as_str(),
        "product"
            | "productname"
            | "productid"
            | "产品"
            | "产品名"
            | "产品名称"
            | "qt"
            | "quantity"
            | "数量"
    ) || name.contains("accessor")
        || name.contains("配件")
        || name.contains("image")
        || name.contains("图片")
        || name.contains("数量")
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn public_and_existing_product_processes_match_the_same_saved_finish() {
        let fixture: serde_json::Value = serde_json::from_str(include_str!(
            "../../tests/fixtures/public-product-parity.json"
        ))
        .unwrap();
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("finish.json");
        let records: Vec<_> = fixture["cases"]
            .as_array()
            .unwrap()
            .iter()
            .map(|sample| serde_json::json!({ "name": sample["finish"] }))
            .collect();
        fs::write(&path, serde_json::to_vec(&records).unwrap()).unwrap();
        for sample in fixture["cases"].as_array().unwrap() {
            let mut assets: Vec<Asset> = ["public", "local"]
                .iter()
                .map(|source| {
                    serde_json::from_value(serde_json::json!({
                        "id": source, "name": sample["name"], "productId": source,
                        "width": 80, "height": 100, "svg": "",
                        "attributes": sample["selections"][source],
                    }))
                    .unwrap()
                })
                .collect();
            fill(&mut assets, &Catalog::File(path.clone())).unwrap();
            for asset in &assets {
                assert_eq!(
                    asset.attributes["Finish"],
                    sample["finish"].as_str().unwrap()
                );
                assert_eq!(asset.attributes["Accessories Color"], "U style-24");
            }
        }
    }
    #[test]
    fn catalog_matches_and_persists_without_overwriting_explicit_finish() {
        let path = std::env::temp_dir().join(format!("finish-test-{}.json", std::process::id()));
        fs::write(&path, r#"[{"name":"Epoxy","labelZh":"滴胶"}]"#).unwrap();
        let mut assets: Vec<Asset> = serde_json::from_str(r#"[{"id":"a","name":"a","productId":"p","width":1,"height":1,"svg":"","attributes":{"Technique":"滴胶","QT":"Epoxy"}},{"id":"b","name":"b","productId":"p","width":1,"height":1,"svg":"","attributes":{"Finish":"Custom","Technique":"滴胶"}},{"id":"c","name":"c","productId":"p","width":1,"height":1,"svg":"","attributes":{"Accessories Color":"滴胶","QT":"Epoxy"}},{"id":"d","name":"d","productId":"p","width":1,"height":1,"svg":"","finishMatchDisabled":true,"attributes":{"Technique":"滴胶"}},{"id":"e","name":"e","productId":"p","width":1,"height":1,"svg":"","attributes":{"工艺":"Epoxy","Technique":"滴胶"}}]"#).unwrap();
        fill(&mut assets, &Catalog::File(path.clone())).unwrap();
        assert_eq!(assets[0].attributes["Finish"], "Epoxy");
        assert_eq!(assets[1].attributes["Finish"], "Custom");
        assert!(!assets[2].attributes.contains_key("Finish"));
        assert!(!assets[3].attributes.contains_key("Finish"));
        assert!(!assets[4].attributes.contains_key("Finish"));
        let _ = fs::remove_file(path);
    }
}
pub(super) fn fill(assets: &mut [Asset], catalog: &Catalog) -> Result<(), String> {
    if assets.iter().all(|a| {
        a.attributes
            .iter()
            .any(|(k, v)| key(k) == "finish" && !v.trim().is_empty())
    }) {
        return Ok(());
    }
    let modified = catalog.modified()?;
    let mut cache = CACHE
        .get_or_init(|| Mutex::new(None))
        .lock()
        .map_err(|e| e.to_string())?;
    if cache
        .as_ref()
        .is_none_or(|(source, time, _)| source != catalog || *time != modified)
    {
        let mut index = HashMap::new();
        for record in catalog.records()? {
            if let Some(name) = record.name.filter(|n| !n.trim().is_empty()) {
                index.insert(key(&name), name.clone());
                if let Some(label) = record.label_zh.filter(|n| !n.trim().is_empty()) {
                    index.insert(key(&label), name);
                }
            }
        }
        *cache = Some((catalog.clone(), modified, index));
    }
    let index = &cache.as_ref().unwrap().2;
    for asset in assets {
        // A user can intentionally clear Finish in the attribute editor. Do
        // not recreate that value from another matching attribute on save.
        if asset.finish_match_disabled {
            continue;
        }
        if asset
            .attributes
            .iter()
            .any(|(k, v)| key(k) == "finish" && !v.trim().is_empty())
        {
            continue;
        }
        // Catalog products persist their selected Finish as the canonical
        // Chinese process field. Treat it as an existing Finish as well, so
        // saving does not create a duplicate legacy `Finish` attribute.
        if asset
            .attributes
            .iter()
            .any(|(k, v)| key(k) == "工艺" && !v.trim().is_empty())
        {
            continue;
        }
        let mut matches = Vec::new();
        for (name, value) in &asset.attributes {
            if excluded(name)
                || value.len() > 1024
                || value.starts_with("data:")
                || value.starts_with("http")
            {
                continue;
            }
            if let Some(found) = index.get(&key(value)) {
                if !matches.contains(found) {
                    matches.push(found.clone());
                }
            }
        }
        if !matches.is_empty() {
            asset
                .attributes
                .insert("Finish".into(), matches.join(" / "));
        }
    }
    Ok(())
}
