use rimecut_timeline::{execute_edit_pair, TScene};
use serde_json::{json, Value};

#[test]
fn source_anchored_curve_split_preserves_source_spans() -> Result<(), Box<dyn std::error::Error>> {
    let mut document: Value = serde_json::from_str(include_str!(
        "../../../../packages/api/__tests__/fixtures/timeline-scene.golden.json"
    ))?;
    let scene = &mut document["scene"];
    let scene_id = scene["id"].clone();
    let element = &mut scene["tracks"]["main"]["elements"][0];
    let element_id = element["id"].clone();
    element["startTime"] = json!(0);
    element["duration"] = json!(240000);
    element["trimStart"] = json!(240000);
    element["trimEnd"] = json!(0);
    element["sourceDuration"] = json!(600000);
    element["retime"] = json!({"mode":"curve","points":[
        {"id":"a","sourceTime":0,"rate":1,"segmentToNext":"step","tangentMode":"flat"},
        {"id":"b","sourceTime":360000,"rate":2,"segmentToNext":"step","tangentMode":"flat"}
    ]});
    let portable = json!({"scenes":[{"sceneId":scene_id,"payload":scene}]});
    let command = json!({"kind":"timeline.split","sceneId":scene_id,"commandId":"split-curve","expectedRevision":0,"payload":{"elementId":element_id,"splitAtTime":180000}});
    let (_, payload) = execute_edit_pair(&portable, &command).map_err(|(_, detail)| detail)?;
    let split: TScene = serde_json::from_value(payload)?;
    let elements = &split.main_track().elements;
    assert_eq!(elements[0].base().trim_end, 120000);
    assert_eq!(elements[1].base().trim_start, 480000);
    assert_eq!(
        elements[0].base().duration + elements[1].base().duration,
        240000
    );
    Ok(())
}
