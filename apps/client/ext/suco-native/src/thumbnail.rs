//! Off-main-thread image inspection and thumbnail downsampling via macOS ImageIO.
use nsh_core::prelude::*;

/// Maximum source image byte size accepted for thumbnail preparation (8 MiB).
pub const MAX_SOURCE_BYTES: usize = 8 * 1024 * 1024;

/// Result of inspecting and optionally downsampling an image into a thumbnail variant.
#[derive(Clone, Debug, JsObject)]
pub struct PreparedThumbnail {
    /// Outcome kind: `"thumbnail"` (downsampled bytes returned), `"original"` (input already fits bounds),
    /// `"animated"` (multi-frame animation; never flattened), or `"skip"` (unsupported or exceeds budget).
    pub kind: String,
    /// Original display-oriented width in pixels (with EXIF orientation applied).
    pub natural_width: u32,
    /// Original display-oriented height in pixels (with EXIF orientation applied).
    pub natural_height: u32,
    /// Output thumbnail width in pixels.
    pub width: u32,
    /// Output thumbnail height in pixels.
    pub height: u32,
    /// MIME type of the output bytes (or original MIME when `kind != "thumbnail"`).
    pub mime: String,
    /// Encoded thumbnail bytes when `kind == "thumbnail"`, otherwise `null`.
    #[prop(nullable)]
    pub bytes: Option<Vec<u8>>,
}

/// Prepares compact static image thumbnails on a background thread using system ImageIO APIs.
#[module]
pub struct ImageThumbnail;

#[module]
impl ImageThumbnail {
    /// Returns true when native thumbnail downsampling is available on this platform.
    pub fn available() -> bool {
        cfg!(target_os = "macos")
    }

    /// Inspects `bytes` and downsamples large static images to fit `max_pixel_size` and `max_output_bytes`.
    pub async fn prepare(
        bytes: Vec<u8>,
        max_pixel_size: u32,
        max_output_bytes: u32,
    ) -> Result<PreparedThumbnail, String> {
        #[cfg(target_os = "macos")]
        return blocking(move || {
            objc2::rc::autoreleasepool(|_| mac::prepare(&bytes, max_pixel_size, max_output_bytes))
        })
        .await
        .map_err(|error| format!("thumbnail task failed: {error}"))?;

        #[cfg(not(target_os = "macos"))]
        {
            let _ = (bytes, max_pixel_size, max_output_bytes);
            Ok(skip_result())
        }
    }
}

fn skip_result() -> PreparedThumbnail {
    PreparedThumbnail {
        kind: "skip".to_string(),
        natural_width: 0,
        natural_height: 0,
        width: 0,
        height: 0,
        mime: String::new(),
        bytes: None,
    }
}

#[cfg(target_os = "macos")]
mod mac {
    use super::{MAX_SOURCE_BYTES, PreparedThumbnail, skip_result};
    use objc2_core_foundation::{
        CFData, CFDictionary, CFMutableData, CFNumber, CFRetained, CFString, CFType, CGFloat,
        kCFBooleanFalse, kCFBooleanTrue,
    };
    use objc2_core_graphics::{CGImage, CGImageAlphaInfo};
    use objc2_image_io::{
        CGImageDestination, CGImageSource, kCGImageDestinationLossyCompressionQuality,
        kCGImagePropertyOrientation, kCGImagePropertyPixelHeight, kCGImagePropertyPixelWidth,
        kCGImageSourceCreateThumbnailFromImageAlways, kCGImageSourceCreateThumbnailWithTransform,
        kCGImageSourceShouldCache, kCGImageSourceShouldCacheImmediately,
        kCGImageSourceThumbnailMaxPixelSize,
    };

    const ANIMATION_UTIS: &[&str] = &[
        "com.compuserve.gif",
        "public.png",
        "org.webmproject.webp",
        "public.heics",
        "public.avis",
        "public.avif",
        "public.jpeg-xl",
    ];

    fn mime_for_uti(uti: &str) -> Option<&'static str> {
        match uti {
            "public.png" => Some("image/png"),
            "public.jpeg" => Some("image/jpeg"),
            "com.compuserve.gif" => Some("image/gif"),
            "org.webmproject.webp" => Some("image/webp"),
            _ => None,
        }
    }

    fn is_animation(source: &CGImageSource, uti: &str) -> bool {
        // SAFETY: plain query on a valid CGImageSource.
        let count = unsafe { source.count() };
        count > 1 && ANIMATION_UTIS.contains(&uti)
    }

    fn primary_index(source: &CGImageSource) -> usize {
        // SAFETY: plain queries on a valid CGImageSource.
        let count = unsafe { source.count() };
        if count <= 1 {
            return 0;
        }
        let primary = unsafe { source.primary_image_index() };
        if primary < count { primary } else { 0 }
    }

    fn oriented_dimensions(source: &CGImageSource, index: usize) -> (u32, u32) {
        // SAFETY: CoreFoundation dictionary queried with documented ImageIO keys and value types.
        unsafe {
            let Some(props) = source.properties_at_index(index, None) else {
                return (0, 0);
            };
            let props: &CFDictionary<CFString, CFType> = props.cast_unchecked();
            let read_u32 = |key: &CFString| {
                props
                    .get(key)
                    .and_then(|v| v.downcast_ref::<CFNumber>().and_then(|n| n.as_i64()))
                    .unwrap_or(0)
                    .clamp(0, u32::MAX as i64) as u32
            };
            let width = read_u32(kCGImagePropertyPixelWidth);
            let height = read_u32(kCGImagePropertyPixelHeight);
            let orientation = read_u32(kCGImagePropertyOrientation);
            match orientation {
                5..=8 => (height, width),
                _ => (width, height),
            }
        }
    }

    fn decode_thumbnail(
        source: &CGImageSource,
        index: usize,
        max_pixel_size: u32,
    ) -> Option<CFRetained<CGImage>> {
        // SAFETY: ImageIO option dictionary built from documented CFString keys and CFType values.
        unsafe {
            let yes: &CFType = kCFBooleanTrue?;
            let no: &CFType = kCFBooleanFalse?;
            let max_size = CFNumber::new_cgfloat(max_pixel_size.max(1) as CGFloat);
            let keys: [&CFString; 5] = [
                kCGImageSourceCreateThumbnailFromImageAlways,
                kCGImageSourceCreateThumbnailWithTransform,
                kCGImageSourceThumbnailMaxPixelSize,
                kCGImageSourceShouldCache,
                kCGImageSourceShouldCacheImmediately,
            ];
            let values: [&CFType; 5] = [yes, yes, &max_size, no, no];
            let options = CFDictionary::from_slices(&keys, &values);
            source.thumbnail_at_index(index, Some(options.as_opaque()))
        }
    }

    fn encode_image(image: &CGImage, uti: &str, quality: Option<f64>) -> Option<Vec<u8>> {
        // SAFETY: CGImageDestination with valid CFMutableData, UTI string, and optional quality dictionary.
        unsafe {
            let out = CFMutableData::new(None, 0)?;
            let destination =
                CGImageDestination::with_data(&out, &CFString::from_str(uti), 1, None)?;
            if let Some(q) = quality {
                let value = CFNumber::new_cgfloat(q as CGFloat);
                let keys: [&CFString; 1] = [kCGImageDestinationLossyCompressionQuality];
                let values: [&CFType; 1] = [&value];
                let properties = CFDictionary::from_slices(&keys, &values);
                destination.add_image(image, Some(properties.as_opaque()));
            } else {
                destination.add_image(image, None);
            }
            if !destination.finalize() {
                return None;
            }
            Some(out.to_vec())
        }
    }

    fn is_opaque(image: &CGImage) -> bool {
        matches!(
            CGImage::alpha_info(Some(image)),
            CGImageAlphaInfo::None
                | CGImageAlphaInfo::NoneSkipFirst
                | CGImageAlphaInfo::NoneSkipLast
        )
    }

    pub(super) fn prepare(
        bytes: &[u8],
        max_pixel_size: u32,
        max_output_bytes: u32,
    ) -> Result<PreparedThumbnail, String> {
        if bytes.is_empty()
            || bytes.len() > MAX_SOURCE_BYTES
            || max_pixel_size == 0
            || max_output_bytes == 0
        {
            return Ok(skip_result());
        }

        let data = CFData::from_bytes(bytes);
        // SAFETY: ImageIO source created over copied CFData bytes.
        let Some(source) = (unsafe { CGImageSource::with_data(&data, None) }) else {
            return Ok(skip_result());
        };
        // SAFETY: plain query on a valid CGImageSource.
        let uti = unsafe { source.r#type() }
            .map(|value| value.to_string())
            .unwrap_or_default();
        let Some(mime) = mime_for_uti(&uti) else {
            return Ok(skip_result());
        };

        if is_animation(&source, &uti) {
            let (natural_width, natural_height) = oriented_dimensions(&source, 0);
            if natural_width == 0 || natural_height == 0 {
                return Ok(skip_result());
            }
            return Ok(PreparedThumbnail {
                kind: "animated".to_string(),
                natural_width,
                natural_height,
                width: natural_width,
                height: natural_height,
                mime: mime.to_string(),
                bytes: None,
            });
        }

        let index = primary_index(&source);
        let (natural_width, natural_height) = oriented_dimensions(&source, index);
        if natural_width == 0 || natural_height == 0 {
            return Ok(skip_result());
        }

        let max_bytes = max_output_bytes as usize;
        let longest = natural_width.max(natural_height);
        if longest <= max_pixel_size && bytes.len() <= max_bytes {
            return Ok(PreparedThumbnail {
                kind: "original".to_string(),
                natural_width,
                natural_height,
                width: natural_width,
                height: natural_height,
                mime: mime.to_string(),
                bytes: None,
            });
        }

        let target_max = max_pixel_size.min(longest).max(1);
        let Some(image) = decode_thumbnail(&source, index, target_max) else {
            return Ok(skip_result());
        };
        let thumb_width = CGImage::width(Some(&image)) as u32;
        let thumb_height = CGImage::height(Some(&image)) as u32;
        if thumb_width == 0 || thumb_height == 0 {
            return Ok(skip_result());
        }

        let opaque = is_opaque(&image);
        let encoded = if mime == "image/jpeg" && opaque {
            encode_image(&image, "public.jpeg", Some(0.85))
                .filter(|buf| buf.len() <= max_bytes)
                .or_else(|| {
                    encode_image(&image, "public.jpeg", Some(0.75))
                        .filter(|buf| buf.len() <= max_bytes)
                })
                .map(|buf| ("image/jpeg", buf))
        } else if !opaque {
            encode_image(&image, "public.png", None)
                .filter(|buf| buf.len() <= max_bytes)
                .map(|buf| ("image/png", buf))
        } else {
            encode_image(&image, "public.png", None)
                .filter(|buf| buf.len() <= max_bytes)
                .map(|buf| ("image/png", buf))
                .or_else(|| {
                    encode_image(&image, "public.jpeg", Some(0.86))
                        .filter(|buf| buf.len() <= max_bytes)
                        .or_else(|| {
                            encode_image(&image, "public.jpeg", Some(0.76))
                                .filter(|buf| buf.len() <= max_bytes)
                        })
                        .map(|buf| ("image/jpeg", buf))
                })
        };

        let Some((out_mime, out_bytes)) = encoded else {
            return Ok(skip_result());
        };

        if longest <= max_pixel_size && out_bytes.len() >= bytes.len() && bytes.len() <= max_bytes {
            return Ok(PreparedThumbnail {
                kind: "original".to_string(),
                natural_width,
                natural_height,
                width: natural_width,
                height: natural_height,
                mime: mime.to_string(),
                bytes: None,
            });
        }

        Ok(PreparedThumbnail {
            kind: "thumbnail".to_string(),
            natural_width,
            natural_height,
            width: thumb_width,
            height: thumb_height,
            mime: out_mime.to_string(),
            bytes: Some(out_bytes),
        })
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use objc2_core_foundation::{CGPoint, CGRect, CGSize};
        use objc2_core_graphics::{
            CGBitmapContextCreate, CGBitmapContextCreateImage, CGColorSpace, CGContext,
        };

        fn solid_cg_image(width: usize, height: usize, with_alpha: bool) -> CFRetained<CGImage> {
            let color_space = CGColorSpace::new_device_rgb().unwrap();
            // kCGImageAlphaPremultipliedLast = 1, kCGImageAlphaNoneSkipLast = 5
            let bitmap_info: u32 = if with_alpha { 1 } else { 5 };
            let mut buffer = vec![0u8; width * height * 4];
            for chunk in buffer.chunks_exact_mut(4) {
                chunk[0] = 64;
                chunk[1] = 128;
                chunk[2] = 220;
                chunk[3] = if with_alpha { 128 } else { 255 };
            }
            // SAFETY: buffer lives until CGBitmapContextCreateImage finishes and matches width * height * 4.
            let context = unsafe {
                CGBitmapContextCreate(
                    buffer.as_mut_ptr().cast(),
                    width,
                    height,
                    8,
                    width * 4,
                    Some(&color_space),
                    bitmap_info,
                )
            }
            .unwrap();
            let rect = CGRect::new(CGPoint::ZERO, CGSize::new(width as f64, height as f64));
            CGContext::set_rgb_fill_color(
                Some(&context),
                0.25,
                0.5,
                0.85,
                if with_alpha { 0.5 } else { 1.0 },
            );
            CGContext::fill_rect(Some(&context), rect);
            CGBitmapContextCreateImage(Some(&context)).unwrap()
        }

        fn make_encoded(width: usize, height: usize, uti: &str, with_alpha: bool) -> Vec<u8> {
            let image = solid_cg_image(width, height, with_alpha);
            encode_image(&image, uti, (uti == "public.jpeg").then_some(0.9)).unwrap()
        }

        fn make_animated_gif(width: usize, height: usize, frames: usize) -> Vec<u8> {
            let image = solid_cg_image(width, height, false);
            let out = CFMutableData::new(None, 0).unwrap();
            // SAFETY: valid CFMutableData and GIF destination for `frames` frames.
            unsafe {
                let dest = CGImageDestination::with_data(
                    &out,
                    &CFString::from_str("com.compuserve.gif"),
                    frames,
                    None,
                )
                .unwrap();
                for _ in 0..frames {
                    dest.add_image(&image, None);
                }
                assert!(dest.finalize());
            }
            out.to_vec()
        }

        #[test]
        fn returns_original_without_reencoding_for_small_static_images() {
            objc2::rc::autoreleasepool(|_| {
                let png = make_encoded(320, 200, "public.png", false);
                let res = prepare(&png, 560, 512 * 1024).unwrap();
                assert_eq!(res.kind, "original");
                assert_eq!((res.natural_width, res.natural_height), (320, 200));
                assert_eq!((res.width, res.height), (320, 200));
                assert_eq!(res.mime, "image/png");
                assert!(res.bytes.is_none());
            });
        }

        #[test]
        fn downsamples_large_static_png_and_jpeg_preserving_natural_dimensions() {
            objc2::rc::autoreleasepool(|_| {
                let big_png = make_encoded(2400, 1200, "public.png", false);
                let png_res = prepare(&big_png, 560, 512 * 1024).unwrap();
                assert_eq!(png_res.kind, "thumbnail");
                assert_eq!(
                    (png_res.natural_width, png_res.natural_height),
                    (2400, 1200)
                );
                assert_eq!((png_res.width, png_res.height), (560, 280));
                assert!(
                    png_res
                        .bytes
                        .as_ref()
                        .is_some_and(|b| !b.is_empty() && b.len() <= 512 * 1024)
                );

                let big_jpg = make_encoded(1920, 1080, "public.jpeg", false);
                let jpg_res = prepare(&big_jpg, 960, 512 * 1024).unwrap();
                assert_eq!(jpg_res.kind, "thumbnail");
                assert_eq!(
                    (jpg_res.natural_width, jpg_res.natural_height),
                    (1920, 1080)
                );
                assert_eq!((jpg_res.width, jpg_res.height), (960, 540));
                assert_eq!(jpg_res.mime, "image/jpeg");
                assert!(
                    jpg_res
                        .bytes
                        .as_ref()
                        .is_some_and(|b| b.starts_with(&[0xff, 0xd8, 0xff]))
                );
            });
        }

        #[test]
        fn preserves_alpha_png_as_png_and_never_flattens_animated_gif() {
            objc2::rc::autoreleasepool(|_| {
                let alpha_png = make_encoded(1200, 800, "public.png", true);
                let alpha_res = prepare(&alpha_png, 560, 512 * 1024).unwrap();
                assert_eq!(alpha_res.kind, "thumbnail");
                assert_eq!(alpha_res.mime, "image/png");
                assert_eq!((alpha_res.width, alpha_res.height), (560, 373));

                let gif = make_animated_gif(640, 480, 3);
                let gif_res = prepare(&gif, 560, 512 * 1024).unwrap();
                assert_eq!(gif_res.kind, "animated");
                assert_eq!((gif_res.natural_width, gif_res.natural_height), (640, 480));
                assert_eq!(gif_res.mime, "image/gif");
                assert!(gif_res.bytes.is_none());
            });
        }

        #[test]
        fn skips_invalid_empty_and_over_budget_inputs() {
            objc2::rc::autoreleasepool(|_| {
                assert_eq!(prepare(&[], 560, 512 * 1024).unwrap().kind, "skip");
                assert_eq!(
                    prepare(b"not an image", 560, 512 * 1024).unwrap().kind,
                    "skip"
                );
                let big = make_encoded(1200, 800, "public.png", false);
                assert_eq!(prepare(&big, 560, 16).unwrap().kind, "skip");
                assert_eq!(prepare(&big, 0, 512 * 1024).unwrap().kind, "skip");
            });
        }
    }
}
