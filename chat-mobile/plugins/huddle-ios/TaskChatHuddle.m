#import <AVFoundation/AVFoundation.h>
#import <React/RCTEventEmitter.h>
#import <React/RCTBridgeModule.h>

@interface TaskChatHuddle : RCTEventEmitter <RCTBridgeModule>
@property(nonatomic,strong) NSTimer *heartbeat;
@property(nonatomic,assign) BOOL listening;
@property(nonatomic,assign) BOOL broadcasting;
@end

static void broadcastEvent(CFNotificationCenterRef center,void *observer,CFStringRef name,const void *object,CFDictionaryRef info) {
  TaskChatHuddle *module=(__bridge TaskChatHuddle *)observer;
  BOOL started=[(__bridge NSString *)name hasSuffix:@".started"];
  dispatch_async(dispatch_get_main_queue(),^{module.broadcasting=started;if(module.listening)[module sendEventWithName:@"taskchat:huddle-broadcast" body:@{@"started":@(started)}];});
}
@implementation TaskChatHuddle
RCT_EXPORT_MODULE()
+ (BOOL)requiresMainQueueSetup {return YES;}
- (dispatch_queue_t)methodQueue {return dispatch_get_main_queue();}
- (instancetype)init {
  if((self=[super init])){
    NSString *group=[[NSBundle mainBundle] objectForInfoDictionaryKey:@"RTCAppGroupIdentifier"];
    if(group)for(NSString *event in @[@"started",@"ended"]){NSString *name=[NSString stringWithFormat:@"%@.huddle.%@",group,event];CFNotificationCenterAddObserver(CFNotificationCenterGetDarwinNotifyCenter(),(__bridge void *)self,broadcastEvent,(__bridge CFStringRef)name,NULL,CFNotificationSuspensionBehaviorDeliverImmediately);}
    [[NSNotificationCenter defaultCenter] addObserver:self selector:@selector(handleAudioRouteChange:) name:AVAudioSessionRouteChangeNotification object:nil];
  }return self;
}
- (NSArray<NSString *> *)supportedEvents {return @[@"taskchat:huddle-heartbeat",@"taskchat:huddle-broadcast",@"taskchat:huddle-audio-route"];}
- (void)startObserving {self.listening=YES;}
- (void)stopObserving {self.listening=NO;}

- (NSDictionary *)currentAudioRouteState {
  AVAudioSession *session=[AVAudioSession sharedInstance];
  AVAudioSessionRouteDescription *current=session.currentRoute;
  NSString *route=@"earpiece";
  id deviceName=[NSNull null];
  BOOL hasBluetooth=NO;
  BOOL hasWired=NO;
  BOOL hasEarpiece=NO;

  for(AVAudioSessionPortDescription *port in current.outputs){
    NSString *type=port.portType;
    if([type isEqualToString:AVAudioSessionPortBluetoothHFP] || [type isEqualToString:AVAudioSessionPortBluetoothA2DP] || [type isEqualToString:AVAudioSessionPortBluetoothLE] || [type isEqualToString:AVAudioSessionPortAirPlay]){
      route=@"bluetooth";
      hasBluetooth=YES;
      if(port.portName.length>0)deviceName=port.portName;
      break;
    }else if([type isEqualToString:AVAudioSessionPortHeadphones] || [type isEqualToString:AVAudioSessionPortUSBAudio] || [type isEqualToString:AVAudioSessionPortLineOut]){
      route=@"wired";
      hasWired=YES;
      if(port.portName.length>0 && ![port.portName isEqualToString:@"Headphones"])deviceName=port.portName;
      break;
    }else if([type isEqualToString:AVAudioSessionPortBuiltInSpeaker]){
      route=@"speaker";
      break;
    }else if([type isEqualToString:AVAudioSessionPortBuiltInReceiver]){
      route=@"earpiece";
      hasEarpiece=YES;
      break;
    }
  }

  for(AVAudioSessionPortDescription *port in session.availableInputs){
    NSString *type=port.portType;
    if([type isEqualToString:AVAudioSessionPortBluetoothHFP] || [type isEqualToString:AVAudioSessionPortBluetoothLE])hasBluetooth=YES;
    else if([type isEqualToString:AVAudioSessionPortHeadsetMic] || [type isEqualToString:AVAudioSessionPortUSBAudio])hasWired=YES;
    else if([type isEqualToString:AVAudioSessionPortBuiltInMic])hasEarpiece=YES;
  }

  NSMutableArray *available=[NSMutableArray array];
  if(hasBluetooth)[available addObject:@"bluetooth"];
  if(hasWired)[available addObject:@"wired"];
  if(hasEarpiece || [route isEqualToString:@"earpiece"])[available addObject:@"earpiece"];
  [available addObject:@"speaker"];

  return @{@"route":route,@"deviceName":deviceName,@"availableRoutes":available};
}

- (void)handleAudioRouteChange:(NSNotification *)notification {
  if(!self.listening)return;
  dispatch_async(dispatch_get_main_queue(),^{
    if(self.listening)[self sendEventWithName:@"taskchat:huddle-audio-route" body:[self currentAudioRouteState]];
  });
}

RCT_EXPORT_METHOD(getAudioRouteState:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject) {
  resolve([self currentAudioRouteState]);
}

RCT_EXPORT_METHOD(start:(BOOL)microphone resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject) {
  [self.heartbeat invalidate];
  __weak TaskChatHuddle *weakSelf=self;
  self.heartbeat=[NSTimer scheduledTimerWithTimeInterval:20 repeats:YES block:^(NSTimer *timer){TaskChatHuddle *strongSelf=weakSelf;if(strongSelf.listening)[strongSelf sendEventWithName:@"taskchat:huddle-heartbeat" body:nil];}];
  resolve(nil);
}
RCT_EXPORT_METHOD(stopBroadcast) {
  NSString *group=[[NSBundle mainBundle] objectForInfoDictionaryKey:@"RTCAppGroupIdentifier"];
  if(group){NSString *name=[group stringByAppendingString:@".huddle.stop"];CFNotificationCenterPostNotification(CFNotificationCenterGetDarwinNotifyCenter(),(__bridge CFStringRef)name,NULL,NULL,true);}
}
RCT_EXPORT_METHOD(stop) {[self.heartbeat invalidate];self.heartbeat=nil;[self stopBroadcast];}
- (void)invalidate {[self stop];[[NSNotificationCenter defaultCenter] removeObserver:self];CFNotificationCenterRemoveEveryObserver(CFNotificationCenterGetDarwinNotifyCenter(),(__bridge void *)self);[super invalidate];}
@end
