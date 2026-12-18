"use client";

import { useEffect, useRef, useState } from "react";
import type { Mesh, Object3D, SkinnedMesh, Texture } from "three";
import { useI18n } from "@/hooks/useI18n";

// parseAsync gets an empty base. Resolve every dependency here, including
// external buffers in a GLB. Never hand an arbitrary URL to the browser.
export function modelResourceUrl(src: string, uri: string) {
  if (/^data:/i.test(uri)) return uri;
  // GLTFLoader creates object URLs for images embedded in buffer views.
  if (uri.startsWith("blob:") && new URL(uri).origin === location.origin) return uri;
  const [route, query] = src.split("?");
  const params = new URLSearchParams(query);
  const parts = params.get("path")!.split("/");
  parts.pop();
  const path = decodeURIComponent(uri.split(/[?#]/, 1)[0]);
  if (!path || /^(?:\/|[a-z][a-z\d+.-]*:)|[\\\p{Cc}]/iu.test(path)) throw new Error("Invalid model resource");
  for (const part of path.split("/")) {
    if (part === "..") {
      if (!parts.pop()) throw new Error("Invalid model resource");
    } else if (part && part !== ".") parts.push(part);
  }
  const resolved = parts.join("/");
  if (!resolved || resolved.length > 1024 || /^[a-z]:/i.test(resolved)) throw new Error("Invalid model resource");
  params.set("path", resolved);
  return route + "?" + params;
}

function disposeScenes(scenes: Object3D[]) {
  const resources = new Set<{ dispose(): void }>();
  for (const scene of scenes) scene.traverse((node) => {
    const mesh = node as Mesh;
    if (mesh.geometry) resources.add(mesh.geometry);
    if ((node as SkinnedMesh).skeleton) resources.add((node as SkinnedMesh).skeleton);
    if (!mesh.material) return;
    for (const material of [mesh.material].flat()) {
      resources.add(material);
      for (const value of Object.values(material)) {
        const texture = value as Texture | null;
        if (texture?.isTexture) {
          resources.add(texture);
          if (texture.image instanceof ImageBitmap) texture.image.close();
        }
      }
    }
  });
  resources.forEach((resource) => resource.dispose());
}

export function ModelPreview({ src, label }: { src: string; label: string }) {
  const { t } = useI18n();
  const host = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<"loading" | "ready" | "webgl" | "previewError">("loading");

  useEffect(() => {
    const container = host.current!;
    const controller = new AbortController();
    const { signal } = controller;
    async function load() {
      const [THREE, { GLTFLoader }, { OrbitControls }] = await Promise.all([
        import("three"), import("three/examples/jsm/loaders/GLTFLoader.js"), import("three/examples/jsm/controls/OrbitControls.js"),
      ]);
      if (signal.aborted) return;
      const canvas = document.createElement("canvas");
      const context = canvas.getContext("webgl2", { alpha: true, antialias: true });
      if (!context) { setState("webgl"); return; }
      const renderer = new THREE.WebGLRenderer({ canvas, context, alpha: true });
      signal.addEventListener("abort", () => {
        renderer.dispose();
        renderer.forceContextLoss();
        canvas.remove();
      });
      const manager = new THREE.LoadingManager();
      signal.addEventListener("abort", () => manager.abort());
      // Three tolerates missing textures. Treat those as incomplete previews.
      let missing = false;
      manager.onError = () => { missing = true; };
      manager.setURLModifier((uri) => {
        try { return modelResourceUrl(src, uri); }
        catch (error) { missing = true; throw error; }
      });
      const response = await fetch(src, { signal });
      if (!response.ok) throw new Error("Model unavailable");
      const bytes = await response.arrayBuffer();
      signal.throwIfAborted();
      const gltf = await new GLTFLoader(manager).parseAsync(bytes, "");
      if (signal.aborted) { disposeScenes(gltf.scenes); return; }
      signal.addEventListener("abort", () => disposeScenes(gltf.scenes));
      const bounds = new THREE.Box3().setFromObject(gltf.scene);
      const { center, radius } = bounds.getBoundingSphere(new THREE.Sphere());
      if (missing || !Number.isFinite(radius) || radius <= 0) throw new Error("Incomplete model");

      const scene = new THREE.Scene();
      const keyLight = new THREE.DirectionalLight(0xffffff, 2);
      keyLight.position.set(3, 4, 5);
      scene.add(gltf.scene, new THREE.HemisphereLight(0xffffff, 0xaaaaaa, 2), keyLight);
      const camera = new THREE.PerspectiveCamera(40, 1, radius / 1000, radius * 100);
      camera.position.copy(center).z += radius;
      const controls = new OrbitControls(camera, canvas);
      controls.target.copy(center);
      controls.minDistance = radius * 0.05;
      controls.maxDistance = radius * 50;
      controls.update();
      signal.addEventListener("abort", () => controls.dispose());
      canvas.tabIndex = 0;
      canvas.addEventListener("keydown", (event) => {
        switch (event.key) {
          case "ArrowLeft": controls.rotateLeft(0.15); break;
          case "ArrowRight": controls.rotateLeft(-0.15); break;
          case "ArrowUp": controls.rotateUp(0.15); break;
          case "ArrowDown": controls.rotateUp(-0.15); break;
          case "+": case "=": controls.dollyIn(0.85); break;
          case "-": controls.dollyOut(0.85); break;
          default: return;
        }
        event.preventDefault();
      }, { signal });

      const draw = () => renderer.render(scene, camera);
      renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
      let distance = radius;
      function resize() {
        const { clientWidth: width, clientHeight: height } = container;
        if (!width || !height) return;
        camera.aspect = width / height;
        const halfAngle = Math.atan(Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)) * Math.min(camera.aspect, 1));
        const fit = radius * 1.08 / Math.sin(halfAngle);
        camera.position.sub(controls.target).multiplyScalar(fit / distance).add(controls.target);
        distance = fit;
        camera.updateProjectionMatrix();
        renderer.setSize(width, height, false);
        draw();
      }
      const observer = new ResizeObserver(resize);
      observer.observe(container);
      signal.addEventListener("abort", () => observer.disconnect());
      controls.addEventListener("change", draw);
      resize();
      container.appendChild(canvas);
      setState("ready");

      if (gltf.animations.length) {
        const mixer = new THREE.AnimationMixer(gltf.scene);
        const motion = matchMedia("(prefers-reduced-motion: reduce)");
        const clip = mixer.clipAction(gltf.animations[0]);
        function play() {
          renderer.setAnimationLoop(null);
          if (motion.matches) return;
          clip.play();
          let previous = performance.now();
          renderer.setAnimationLoop((now) => {
            mixer.update(Math.max(0, now - previous) / 1000);
            previous = now;
            draw();
          });
        }
        motion.addEventListener("change", play, { signal });
        signal.addEventListener("abort", () => {
          mixer.stopAllAction();
          mixer.uncacheRoot(gltf.scene);
        });
        play();
      }
    }
    void load().catch(() => {
      if (!signal.aborted) {
        controller.abort();
        setState("previewError");
      }
    });
    return () => controller.abort();
  }, [src]);

  return <div className="cloud-model" ref={host} role="group" aria-label={t("cloudDelivery.model", { name: label })}>
    {state !== "ready" && <p role="status">{t(`cloudDelivery.${state}`)}</p>}
  </div>;
}
