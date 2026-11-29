use serde::Deserialize;

#[derive(Deserialize)]
#[serde(rename_all = "snake_case", tag = "kind")]
pub enum Content {
    Document { html: String, text: String },
    Image { png: String },
}

#[tauri::command]
pub fn copy_review(content: Content) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    return macos::write(content, &macos::NSPasteboard::generalPasteboard());

    #[cfg(not(target_os = "macos"))]
    {
        let _ = content;
        Err("Open the workspace in your browser to copy this revision.".into())
    }
}

#[cfg(target_os = "macos")]
mod macos {
    use super::Content;
    use base64::{engine::general_purpose::STANDARD, Engine};
    use objc2::runtime::ProtocolObject;
    pub use objc2_app_kit::NSPasteboard;
    use objc2_app_kit::{
        NSPasteboardItem, NSPasteboardTypeHTML, NSPasteboardTypePNG, NSPasteboardTypeString,
    };
    use objc2_foundation::{NSArray, NSData, NSString};

    pub fn write(content: Content, pasteboard: &NSPasteboard) -> Result<(), String> {
        let item = NSPasteboardItem::new();
        // The exported AppKit type identifiers are immutable and present on macOS.
        let ready = unsafe {
            match content {
                Content::Document { html, text } => {
                    item.setData_forType(&NSData::with_bytes(html.as_bytes()), NSPasteboardTypeHTML)
                        && item
                            .setString_forType(&NSString::from_str(&text), NSPasteboardTypeString)
                }
                Content::Image { png } => {
                    let data = STANDARD
                        .decode(png)
                        .map_err(|_| "Invalid clipboard image")?;
                    item.setData_forType(&NSData::with_bytes(&data), NSPasteboardTypePNG)
                }
            }
        };
        if !ready {
            return Err("The clipboard content could not be prepared.".into());
        }
        let items = NSArray::from_slice(&[ProtocolObject::from_ref(&*item)]);
        pasteboard.clearContents();
        if !pasteboard.writeObjects(&items) {
            return Err("The macOS clipboard could not be written. Try copying again.".into());
        }
        Ok(())
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn writes_rich_and_plain_representations_and_a_separate_png_item() {
            let pasteboard = NSPasteboard::pasteboardWithUniqueName();
            let html = "<h1>Parcel routing — Version 2</h1>";
            let text = "Parcel routing — Version 2";
            write(
                Content::Document {
                    html: html.into(),
                    text: text.into(),
                },
                &pasteboard,
            )
            .unwrap();
            unsafe {
                assert_eq!(
                    pasteboard
                        .dataForType(NSPasteboardTypeHTML)
                        .unwrap()
                        .to_vec(),
                    html.as_bytes()
                );
                assert_eq!(
                    pasteboard
                        .stringForType(NSPasteboardTypeString)
                        .unwrap()
                        .to_string(),
                    text
                );
            }
            let png = b"\x89PNG\r\n\x1a\n";
            write(
                Content::Image {
                    png: STANDARD.encode(png),
                },
                &pasteboard,
            )
            .unwrap();
            unsafe {
                assert_eq!(
                    pasteboard
                        .dataForType(NSPasteboardTypePNG)
                        .unwrap()
                        .to_vec(),
                    png
                );
                assert!(pasteboard.dataForType(NSPasteboardTypeHTML).is_none());
            }
            pasteboard.clearContents();
        }
    }
}
