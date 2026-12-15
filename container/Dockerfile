# Cloudflare Containers 용 미디어 변환 서비스
# 의존성 0 (npm install 불필요): node:http + child_process + ImageMagick + ffmpeg
#
# 기본 이미지를 node:24-trixie-slim(Debian 13) 로 잡은 이유(실측):
#  - bookworm 의 imagemagick 패키지는 ImageMagick 6.9 라서 `magick` 명령이 아예 없다(서버는 500 으로 실패).
#  - trixie 의 imagemagick 패키지는 ImageMagick 7.1.1(`magick` 있음) 이고 HEIC/AVIF(libheif 1.23) 를 읽는다.
#  - librsvg2-bin: ImageMagick 7 은 SVG 를 rsvg-convert delegate 로 래스터화하므로 반드시 필요하다(없으면 SVG 디코드 실패).
#  - JXL: Debian 의 ImageMagick 은 JXL coder 를 빌드하지 않는다. 대신 ffmpeg 가 libjxl decoder 를 내장하고 있어
#    server.mjs 가 JXL 을 ffmpeg 로 우회 디코드한다.
FROM node:24-trixie-slim

RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg imagemagick librsvg2-bin \
 && rm -rf /var/lib/apt/lists/*

# ImageMagick 보안 정책. 이 서비스는 신뢰할 수 없는 업로드를 래스터화한다.
#  - SVG 는 래스터화 대상이므로 유지한다(rsvg-convert delegate 도 허용).
#  - 스크립트/임베디드 위임으로 이어질 수 있는 위험 코더(PS/PDF/EPS/MVG/MSL/TEXT/SHOW/WIN/PLT)와
#    외부 프로토콜 coder(URL/HTTPS/FTP/SSH), 파일 경로 인젝션(@file) 은 명시적으로 차단한다.
#    ImageMagick 7 은 policy.xml 이라는 이름만 읽는다. 규칙은 먼저 나온 것이 우선하므로 기존 <policymap> 여는 태그
#    바로 뒤에 삽입한다(XML 선언/DOCTYPE 뒤에 두어 문서 구조를 유지한다).
RUN set -eu; \
    policy=/etc/ImageMagick-7/policy.xml; \
    [ -f "$policy" ] || { echo "policy.xml not found" >&2; exit 1; }; \
    { \
      for c in PS PS2 PS3 PDF EPS EPI EPT MVG MSL TEXT SHOW WIN PLT URL HTTPS FTP SSH; do \
        printf '  <policy domain="coder" rights="none" pattern="%s" />\n' "$c"; \
      done; \
      printf '%s\n' '  <policy domain="path" rights="none" pattern="@*" />'; \
    } > /tmp/policy-rules.xml; \
    awk -v rules=/tmp/policy-rules.xml 'FNR==NR { r = r $0 "\n"; next } { print; if (done == 0 && $0 ~ /<policymap>/) { printf "%s", r; done = 1 } } END { if (done != 1) exit 3 }' /tmp/policy-rules.xml "$policy" > /tmp/policy-new.xml; \
    mv /tmp/policy-new.xml "$policy"; \
    rm -f /tmp/policy-rules.xml

# 필요한 코더가 실제로 동작하는지 빌드 시점에 검증한다. 하나라도 실패하면 빌드를 실패시킨다.
# HEIC/AVIF/JXL 은 ffmpeg 로 만들 수 없거나(HEIF muxer 없음) 다른 포맷으로 떨어지므로,
# 실제 샘플(2x2 흰 이미지)을 base64 로 임베드해 디코드를 검증한다.
RUN set -eu; \
    magick -version | head -n 1; \
    ffmpeg -version | head -n 1; \
    magick -size 2x2 xc:white /tmp/base.png; \
    for coder in PNG JPEG GIF TIFF WEBP; do \
      magick /tmp/base.png "/tmp/p.$coder"; \
      magick identify -format '%m %w %h' "/tmp/p.$coder" | grep -qx "$coder 2 2" || { echo "ERROR: $coder round-trip failed" >&2; exit 1; }; \
      echo "coder $coder: OK"; \
    done; \
    printf '%s' 'AAAAGGZ0eXBoZWl4AAAAAG1pZjFoZWl4AAABZ21ldGEAAAAAAAAAIWhkbHIAAAAAAAAAAHBpY3QAAAAAAAAAAAAAAAAAAAAAImlsb2MAAAAAREAAAQABAAAAAAGHAAEAAAAAAAAAKAAAACNpaW5mAAAAAAABAAAAFWluZmUCAAAAAAEAAGh2YzEAAAAADnBpdG0AAAAAAAEAAADnaXBycAAAAMhpcGNvAAAAdGh2Y0MBBAgAAACZuAAAAAAe8AD8/fz8AAAPA2AAAQAXQAEMAf//BAgAAAMAmbgAAAMAAB66AkBhAAEAKUIBAQQIAAADAJm4AAADAAAeoCCBBFKW6q6a5uAhoMCAAAAMgAAAAwCEYgABAAZEAcFzwYkAAAAUaXNwZQAAAAAAAABAAAAAQAAAAChjbGFwAAAAAgAAAAEAAAACAAAAAf///8IAAAAC////wgAAAAIAAAAQcGl4aQAAAAADDAwMAAAAF2lwbWEAAAAAAAAAAQABBIECBIMAAAAwbWRhdAAAACQoAa8TITFS9rWngv/9Mbsq+We1gLqGrtYCoJUllXXyiXJnI+A=' | base64 -d > /tmp/p.heic; \
    magick identify -format '%m %w %h' /tmp/p.heic | grep -qx "HEIC 2 2" || { echo "ERROR: HEIC decode failed" >&2; exit 1; }; \
    echo "coder HEIC: OK"; \
    printf '%s' 'AAAAHGZ0eXBhdmlmAAAAAG1pZjFhdmlmbWlhZgAAANZtZXRhAAAAAAAAACFoZGxyAAAAAAAAAABwaWN0AAAAAAAAAAAAAAAAAAAAACJpbG9jAAAAAERAAAEAAQAAAAAA+gABAAAAAAAAACEAAAAjaWluZgAAAAAAAQAAABVpbmZlAgAAAAABAABhdjAxAAAAAA5waXRtAAAAAAABAAAAVmlwcnAAAAA4aXBjbwAAAAxhdjFDgUBsAAAAABRpc3BlAAAAAAAAAAIAAAACAAAAEHBpeGkAAAAAAwwMDAAAABZpcG1hAAAAAAAAAAEAAQOBAgMAAAApbWRhdBIACghYADa0BDQbhDITGUeHhiGJpppmgAAAkD+bDGCKZg==' | base64 -d > /tmp/p.avif; \
    magick identify -format '%m %w %h' /tmp/p.avif | grep -qx "AVIF 2 2" || { echo "ERROR: AVIF decode failed" >&2; exit 1; }; \
    echo "coder AVIF: OK"; \
    printf '%s\n' '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><rect width="4" height="4" fill="red"/></svg>' > /tmp/p.svg; \
    magick '/tmp/p.svg[0]' -auto-orient /tmp/p.svg.png; \
    magick identify -format '%m %w %h' /tmp/p.svg.png | grep -qx "PNG 4 4" || { echo "ERROR: SVG rasterize failed (rsvg-convert delegate)" >&2; exit 1; }; \
    echo "coder SVG: OK"; \
    printf '%s' '/woIEPxkAgATiAIAWAC1n+AljM32wiAh4bBhiDfHB0NMKkkA' | base64 -d > /tmp/p.jxl; \
    ffmpeg -nostdin -v error -y -i /tmp/p.jxl -frames:v 1 /tmp/p.jxl.png; \
    magick identify -format '%m %w %h' /tmp/p.jxl.png | grep -qx "PNG 2 2" || { echo "ERROR: JXL decode via ffmpeg failed" >&2; exit 1; }; \
    echo "coder JXL (via ffmpeg): OK"; \
    magick -list policy | grep -qE 'rights: None' || { echo "ERROR: policy hardening not loaded" >&2; exit 1; }; \
    echo "policy: blocking rules loaded"; \
    rm -f /tmp/base.png /tmp/p.PNG /tmp/p.JPEG /tmp/p.GIF /tmp/p.TIFF /tmp/p.WEBP /tmp/p.heic /tmp/p.avif /tmp/p.svg /tmp/p.svg.png /tmp/p.jxl /tmp/p.jxl.png

WORKDIR /app
COPY server.mjs .
EXPOSE 8080
CMD ["node", "server.mjs"]
