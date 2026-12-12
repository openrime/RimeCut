import type { CSSProperties, ImgHTMLAttributes } from "react";

interface ImageProps extends Omit<ImgHTMLAttributes<HTMLImageElement>, "src"> {
  src?: string | { src: string; height?: number; width?: number };
  alt: string;
  width?: number;
  height?: number;
  fill?: boolean;
  sizes?: string;
  quality?: number;
  priority?: boolean;
  placeholder?: string;
  blurDataURL?: string;
  unoptimized?: boolean;
  loader?: (p: { src: string; width: number; quality?: number }) => string;
}

const fillStyle: CSSProperties = {
  position: "absolute",
  top: 0,
  left: 0,
  width: "100%",
  height: "100%",
};

export default function Image({
  src,
  alt,
  width,
  height,
  fill,
  sizes,
  quality: _quality,
  priority,
  placeholder: _placeholder,
  blurDataURL: _blurDataURL,
  unoptimized: _unoptimized,
  loader: _loader,
  style,
  ...rest
}: ImageProps) {
  const resolvedSrc = typeof src === "object" ? src?.src : src;

  const imgStyle: CSSProperties = fill
    ? { ...fillStyle, objectFit: "cover", ...style }
    : { ...style };

  return (
    <img
      src={resolvedSrc ?? ""}
      alt={alt}
      width={fill ? undefined : width}
      height={fill ? undefined : height}
      loading={priority ? "eager" : rest.loading ?? "lazy"}
      decoding="async"
      style={imgStyle}
      {...rest}
    />
  );
}
