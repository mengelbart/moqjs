export const DRAFT_IETF_MOQ_TRANSPORT_01 = 0xff000001;
export const DRAFT_IETF_MOQ_TRANSPORT_02 = 0xff000002;
export const DRAFT_IETF_MOQ_TRANSPORT_03 = 0xff000003;
export const DRAFT_IETF_MOQ_TRANSPORT_04 = 0xff000004;
export const DRAFT_IETF_MOQ_TRANSPORT_05 = 0xff000005;
export const CURRENT_SUPPORTED_DRAFT = DRAFT_IETF_MOQ_TRANSPORT_05;

export enum MessageType {
  ObjectStream = 0x00,
  ObjectDatagram = 0x01,
  SubscribeUpdate = 0x02,
  Subscribe = 0x03,
  SubscribeOk = 0x04,
  SubscribeError = 0x05,
  Announce = 0x06,
  AnnounceOk = 0x07,
  AnnounceError = 0x08,
  Unannounce = 0x09,
  Unsubscribe = 0x0a,
  SubscribeDone = 0x0b,
  AnnounceCancel = 0x0c,
  GoAway = 0x10,
  ClientSetup = 0x40,
  ServerSetup = 0x41,
  StreamHeaderTrack = 0x50,
  StreamHeaderGroup = 0x51,
}
