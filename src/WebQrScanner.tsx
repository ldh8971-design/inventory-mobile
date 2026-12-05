import { useEffect, useRef, useState } from 'react';
import { Pressable, SafeAreaView, StyleSheet, Text, View } from 'react-native';
import jsQR from 'jsqr';

type Props = {
  onScanned: (data: string) => void;
  onClose: () => void;
};

/**
 * Pure-web HTTPS camera QR scanner using getUserMedia + jsQR.
 * Works on both iPhone Safari (PWA) and Android Chrome over GitHub Pages HTTPS.
 */
export function WebQrScanner({ onScanned, onClose }: Props) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const firedRef = useRef(false);
  const [errorMsg, setErrorMsg] = useState<string>('');

  useEffect(() => {
    let stream: MediaStream | null = null;
    let rafId = 0;
    let active = true;

    async function start() {
      try {
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
          setErrorMsg('이 브라우저에서는 카메라 스캔을 지원하지 않습니다. HTTPS 환경인지 확인해 주세요.');
          return;
        }
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: 'environment' } },
          audio: false,
        });
        if (!active) {
          stream.getTracks().forEach(t => t.stop());
          return;
        }
        const video = videoRef.current;
        if (!video) return;
        video.srcObject = stream;
        video.setAttribute('playsinline', 'true');
        await video.play();

        const tick = () => {
          if (!active || firedRef.current) return;
          const v = videoRef.current;
          const c = canvasRef.current;
          if (v && c && v.readyState === v.HAVE_ENOUGH_DATA && v.videoWidth > 0) {
            c.width = v.videoWidth;
            c.height = v.videoHeight;
            const ctx = c.getContext('2d', { willReadFrequently: true });
            if (ctx) {
              ctx.drawImage(v, 0, 0, c.width, c.height);
              const imgData = ctx.getImageData(0, 0, c.width, c.height);
              const code = jsQR(imgData.data, imgData.width, imgData.height, { inversionAttempts: 'dontInvert' });
              if (code?.data) {
                firedRef.current = true;
                onScanned(code.data);
                return;
              }
            }
          }
          rafId = requestAnimationFrame(tick);
        };
        rafId = requestAnimationFrame(tick);
      } catch {
        setErrorMsg('카메라 권한이 거부되었거나 카메라를 열 수 없습니다. 권한 허용 후 다시 시도하세요.');
      }
    }

    void start();
    return () => {
      active = false;
      if (rafId) cancelAnimationFrame(rafId);
      if (stream) stream.getTracks().forEach(t => t.stop());
    };
  }, [onScanned]);

  return (
    <SafeAreaView style={styles.scanner}>
      <View style={styles.header}>
        <Text style={styles.title}>재고 QR코드 스캔</Text>
        <Pressable accessibilityRole="button" onPress={onClose}>
          <Text style={styles.close}>닫기</Text>
        </Pressable>
      </View>
      <View style={styles.videoWrap}>
        {errorMsg ? (
          <Text style={styles.err}>{errorMsg}</Text>
        ) : (
          <>
            <video
              ref={videoRef}
              style={{ width: '100%', height: '100%', objectFit: 'cover' }}
              muted
              playsInline
            />
            <canvas ref={canvasRef} style={{ display: 'none' }} />
          </>
        )}
      </View>
      <Text style={styles.help}>제품 라벨의 QR코드를 화면 중앙에 맞춰 주세요.</Text>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  scanner: { flex: 1, backgroundColor: '#102a30' },
  header: { padding: 20, flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  title: { color: '#fff', fontWeight: '800', fontSize: 18 },
  close: { color: '#fff', padding: 7, fontWeight: '700' },
  videoWrap: { flex: 1, justifyContent: 'center', alignItems: 'center', overflow: 'hidden' },
  err: { color: '#fecaca', textAlign: 'center', padding: 24, fontSize: 14, lineHeight: 22 },
  help: { color: '#fff', textAlign: 'center', padding: 22 },
});
