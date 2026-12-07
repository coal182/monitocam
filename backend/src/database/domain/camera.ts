/** Plain camera metadata returned by the repository seam. */
export interface Camera {
  id: number;
  name: string;
  rtsp_url: string;
  enabled: boolean;
  created_at: string;
}

export interface NewCamera {
  name: string;
  rtsp_url: string;
  enabled: boolean;
}
