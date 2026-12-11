use std::borrow::Cow;

/// Common Traditional-to-Simplified Chinese character pairs sorted by the
/// Traditional character's Unicode scalar value for O(log n) lookup.
const TRAD_TO_SIMP: &[(char, char)] = &[
    ('並', '并'),
    ('乾', '干'),
    ('亞', '亚'),
    ('來', '来'),
    ('個', '个'),
    ('備', '备'),
    ('傳', '传'),
    ('僅', '仅'),
    ('價', '价'),
    ('優', '优'),
    ('儲', '储'),
    ('內', '内'),
    ('兩', '两'),
    ('冊', '册'),
    ('別', '别'),
    ('刪', '删'),
    ('剛', '刚'),
    ('創', '创'),
    ('動', '动'),
    ('務', '务'),
    ('區', '区'),
    ('參', '参'),
    ('啞', '哑'),
    ('啟', '启'),
    ('單', '单'),
    ('國', '国'),
    ('圍', '围'),
    ('圓', '圆'),
    ('圖', '图'),
    ('團', '团'),
    ('堅', '坚'),
    ('場', '场'),
    ('塊', '块'),
    ('塗', '涂'),
    ('墊', '垫'),
    ('壓', '压'),
    ('夠', '够'),
    ('夾', '夹'),
    ('實', '实'),
    ('審', '审'),
    ('寫', '写'),
    ('寬', '宽'),
    ('寶', '宝'),
    ('將', '将'),
    ('專', '专'),
    ('對', '对'),
    ('導', '导'),
    ('層', '层'),
    ('屬', '属'),
    ('帶', '带'),
    ('庫', '库'),
    ('廢', '废'),
    ('廣', '广'),
    ('張', '张'),
    ('強', '强'),
    ('彈', '弹'),
    ('徑', '径'),
    ('從', '从'),
    ('復', '复'),
    ('態', '态'),
    ('應', '应'),
    ('戰', '战'),
    ('換', '换'),
    ('據', '据'),
    ('擴', '扩'),
    ('擺', '摆'),
    ('數', '数'),
    ('時', '时'),
    ('書', '书'),
    ('柵', '栅'),
    ('桿', '杆'),
    ('條', '条'),
    ('標', '标'),
    ('樣', '样'),
    ('橋', '桥'),
    ('機', '机'),
    ('橫', '横'),
    ('檔', '档'),
    ('檢', '检'),
    ('歸', '归'),
    ('氣', '气'),
    ('淺', '浅'),
    ('測', '测'),
    ('準', '准'),
    ('滿', '满'),
    ('漸', '渐'),
    ('濾', '滤'),
    ('為', '为'),
    ('無', '无'),
    ('熱', '热'),
    ('燙', '烫'),
    ('狀', '状'),
    ('獨', '独'),
    ('現', '现'),
    ('環', '环'),
    ('產', '产'),
    ('畫', '画'),
    ('異', '异'),
    ('當', '当'),
    ('確', '确'),
    ('碼', '码'),
    ('稱', '称'),
    ('筆', '笔'),
    ('節', '节'),
    ('範', '范'),
    ('簡', '简'),
    ('紅', '红'),
    ('紋', '纹'),
    ('紙', '纸'),
    ('細', '细'),
    ('終', '终'),
    ('組', '组'),
    ('結', '结'),
    ('給', '给'),
    ('統', '统'),
    ('絲', '丝'),
    ('經', '经'),
    ('綠', '绿'),
    ('維', '维'),
    ('網', '网'),
    ('緊', '紧'),
    ('線', '线'),
    ('緣', '缘'),
    ('編', '编'),
    ('縫', '缝'),
    ('縮', '缩'),
    ('縱', '纵'),
    ('總', '总'),
    ('織', '织'),
    ('繞', '绕'),
    ('繪', '绘'),
    ('繼', '继'),
    ('續', '续'),
    ('聯', '联'),
    ('膠', '胶'),
    ('舊', '旧'),
    ('蓋', '盖'),
    ('藍', '蓝'),
    ('藝', '艺'),
    ('號', '号'),
    ('補', '补'),
    ('裝', '装'),
    ('製', '制'),
    ('複', '复'),
    ('規', '规'),
    ('視', '视'),
    ('親', '亲'),
    ('覽', '览'),
    ('觸', '触'),
    ('訂', '订'),
    ('計', '计'),
    ('記', '记'),
    ('設', '设'),
    ('許', '许'),
    ('註', '注'),
    ('試', '试'),
    ('詳', '详'),
    ('認', '认'),
    ('語', '语'),
    ('說', '说'),
    ('調', '调'),
    ('請', '请'),
    ('論', '论'),
    ('讀', '读'),
    ('變', '变'),
    ('讓', '让'),
    ('貼', '贴'),
    ('資', '资'),
    ('質', '质'),
    ('購', '购'),
    ('車', '车'),
    ('軌', '轨'),
    ('軟', '软'),
    ('載', '载'),
    ('輕', '轻'),
    ('輪', '轮'),
    ('輸', '输'),
    ('轉', '转'),
    ('這', '这'),
    ('連', '连'),
    ('進', '进'),
    ('過', '过'),
    ('達', '达'),
    ('選', '选'),
    ('還', '还'),
    ('邊', '边'),
    ('釘', '钉'),
    ('針', '针'),
    ('鈴', '铃'),
    ('銀', '银'),
    ('銅', '铜'),
    ('銳', '锐'),
    ('銷', '销'),
    ('鋁', '铝'),
    ('錄', '录'),
    ('鎖', '锁'),
    ('鏈', '链'),
    ('鏡', '镜'),
    ('長', '长'),
    ('門', '门'),
    ('閃', '闪'),
    ('閉', '闭'),
    ('開', '开'),
    ('間', '间'),
    ('關', '关'),
    ('陰', '阴'),
    ('陽', '阳'),
    ('階', '阶'),
    ('際', '际'),
    ('隨', '随'),
    ('隱', '隐'),
    ('雙', '双'),
    ('雜', '杂'),
    ('離', '离'),
    ('電', '电'),
    ('霧', '雾'),
    ('靜', '静'),
    ('頁', '页'),
    ('頂', '顶'),
    ('項', '项'),
    ('順', '顺'),
    ('預', '预'),
    ('領', '领'),
    ('頭', '头'),
    ('頻', '频'),
    ('題', '题'),
    ('顏', '颜'),
    ('類', '类'),
    ('顯', '显'),
    ('風', '风'),
    ('飛', '飞'),
    ('飾', '饰'),
    ('麵', '面'),
    ('黃', '黄'),
    ('點', '点'),
    ('齊', '齐'),
    ('齒', '齿'),
    ('龍', '龙'),
];

fn to_simplified_char(ch: char) -> char {
    if ch.is_ascii() {
        return ch;
    }
    match TRAD_TO_SIMP.binary_search_by_key(&ch, |&(trad, _)| trad) {
        Ok(idx) => TRAD_TO_SIMP[idx].1,
        Err(_) => ch,
    }
}

pub(crate) fn to_simplified_str(input: &str) -> Cow<'_, str> {
    if input.is_ascii() {
        return Cow::Borrowed(input);
    }
    let mut out: Option<String> = None;
    for (idx, ch) in input.char_indices() {
        let simp = to_simplified_char(ch);
        if simp != ch {
            let buf = out.get_or_insert_with(|| {
                let mut s = String::with_capacity(input.len());
                s.push_str(&input[..idx]);
                s
            });
            buf.push(simp);
        } else if let Some(buf) = out.as_mut() {
            buf.push(ch);
        }
    }
    match out {
        Some(s) => Cow::Owned(s),
        None => Cow::Borrowed(input),
    }
}

fn normalize_url_fragments(input: &str) -> Cow<'_, str> {
    if input.is_ascii() || !input.contains("url(#") {
        return Cow::Borrowed(input);
    }
    let mut out: Option<String> = None;
    let mut cursor = 0;
    while let Some(rel) = input[cursor..].find("url(#") {
        let start = cursor + rel + 5;
        let end = input[start..]
            .find(')')
            .map(|offset| start + offset)
            .unwrap_or(input.len());
        let fragment = &input[start..end];
        if let Cow::Owned(normalized) = to_simplified_str(fragment) {
            let buf = out.get_or_insert_with(|| {
                let mut s = String::with_capacity(input.len());
                s.push_str(&input[..start]);
                s
            });
            if buf.len() < start {
                buf.push_str(&input[buf.len()..start]);
            }
            buf.push_str(&normalized);
            cursor = end;
            continue;
        }
        cursor = end;
    }
    if let Some(mut buf) = out {
        if buf.len() < input.len() {
            let tail_start = cursor.max(buf.len());
            if tail_start < input.len() {
                buf.push_str(&input[tail_start..]);
            }
        }
        Cow::Owned(buf)
    } else {
        Cow::Borrowed(input)
    }
}

/// Normalize Traditional Chinese characters in SVG identifier/label attributes
/// (and internal `#...` fragment references) to Simplified Chinese on import,
/// without touching `<text>` artwork content or embedded base64 images.
pub(crate) fn normalize_svg_traditional_attrs(svg: &str) -> Cow<'_, str> {
    let Ok(doc) = roxmltree::Document::parse_with_options(
        svg,
        roxmltree::ParsingOptions {
            allow_dtd: true,
            ..Default::default()
        },
    ) else {
        return Cow::Borrowed(svg);
    };

    let mut edits: Vec<(std::ops::Range<usize>, String)> = Vec::new();
    for node in doc.descendants().filter(|n| n.is_element()) {
        for attr in node.attributes() {
            let range = attr.range_value();
            let raw = &svg[range.clone()];
            if raw.is_ascii() {
                continue;
            }
            let updated = match attr.name() {
                "id" | "data-name" | "label" | "name" => to_simplified_str(raw),
                "href" if raw.starts_with('#') => to_simplified_str(raw),
                "style" | "clip-path" | "mask" | "filter" => normalize_url_fragments(raw),
                _ => continue,
            };
            if let Cow::Owned(replacement) = updated {
                edits.push((range, replacement));
            }
        }
    }

    if edits.is_empty() {
        return Cow::Borrowed(svg);
    }

    edits.sort_by_key(|(range, _)| range.start);
    let mut result = String::with_capacity(svg.len());
    let mut last = 0;
    for (range, replacement) in edits {
        if range.start < last {
            continue;
        }
        result.push_str(&svg[last..range.start]);
        result.push_str(&replacement);
        last = range.end;
    }
    result.push_str(&svg[last..]);
    Cow::Owned(result)
}

#[cfg(test)]
mod tests {
    use super::normalize_svg_traditional_attrs;
    use std::borrow::Cow;

    #[test]
    fn normalizes_traditional_layer_id_and_preserves_text_and_base64() {
        let svg = r#"<svg xmlns="http://www.w3.org/2000/svg"><g id="圖層_x0020_1" data-name="出血線"><text>繁體設計</text><image href="data:image/png;base64,AA=="/></g></svg>"#;
        let normalized = normalize_svg_traditional_attrs(svg);
        assert!(normalized.contains(r#"id="图层_x0020_1""#));
        assert!(normalized.contains(r#"data-name="出血线""#));
        assert!(normalized.contains("<text>繁體設計</text>"));
    }

    #[test]
    fn normalizes_clip_path_and_use_href_references_consistently() {
        let svg = r##"<svg xmlns="http://www.w3.org/2000/svg"><defs><clipPath id="裁切線_1"><rect width="10" height="10"/></clipPath></defs><g style="clip-path:url(#裁切線_1)"><use href="#圖示_1"/></g></svg>"##;
        let normalized = normalize_svg_traditional_attrs(svg);
        assert!(normalized.contains(r#"id="裁切线_1""#));
        assert!(normalized.contains("url(#裁切线_1)"));
        assert!(normalized.contains(r##"href="#图示_1""##));
    }

    #[test]
    fn returns_borrowed_when_no_traditional_chinese_in_attrs() {
        let svg = r#"<svg xmlns="http://www.w3.org/2000/svg"><g id="图层_x0020_1"><text>繁體設計</text></g></svg>"#;
        assert!(matches!(normalize_svg_traditional_attrs(svg), Cow::Borrowed(_)));
    }
}
