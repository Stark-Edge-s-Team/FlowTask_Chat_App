const {withAndroidManifest,withMainApplication,withDangerousMod,AndroidConfig,createRunOncePlugin}=require('expo/config-plugins');
const fs=require('node:fs');
const path=require('node:path');

// App-owned Android call lifetime. The service runs only after an explicit
// join and is stopped on leave/logout; it never auto-starts at boot.
const service=`package com.taskchat.huddle;
import android.app.*;
import android.content.*;
import android.content.pm.ServiceInfo;
import android.os.*;

public final class HuddleCallService extends Service {
  private final Handler handler=new Handler(Looper.getMainLooper());
  private PowerManager.WakeLock wakeLock;
  private final Runnable heartbeat=new Runnable(){public void run(){
    if(wakeLock!=null){if(wakeLock.isHeld())wakeLock.release();wakeLock.acquire(60000);}
    HuddleCallModule.pulse();handler.postDelayed(this,20000);
  }};
  @Override public void onCreate(){super.onCreate();
    PowerManager power=(PowerManager)getSystemService(POWER_SERVICE);
    wakeLock=power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK,"TaskChat:Huddle");
    wakeLock.setReferenceCounted(false);
  }
  @Override public int onStartCommand(Intent intent,int flags,int startId){
    if(!HuddleCallModule.desiredActive){stopSelf();return START_NOT_STICKY;}
    NotificationManager manager=(NotificationManager)getSystemService(NOTIFICATION_SERVICE);
    if(Build.VERSION.SDK_INT>=26){NotificationChannel channel=new NotificationChannel("huddle_active","Active Huddle",NotificationManager.IMPORTANCE_LOW);channel.setSound(null,null);manager.createNotificationChannel(channel);}
    Intent launch=getPackageManager().getLaunchIntentForPackage(getPackageName());
    PendingIntent open=launch==null?null:PendingIntent.getActivity(this,0,launch,PendingIntent.FLAG_UPDATE_CURRENT|PendingIntent.FLAG_IMMUTABLE);
    Notification.Builder builder=Build.VERSION.SDK_INT>=26?new Notification.Builder(this,"huddle_active"):new Notification.Builder(this);
    Notification notification=builder.setSmallIcon(getApplicationInfo().icon).setContentTitle("TaskChat Huddle")
      .setContentText("Call in progress · tap to return").setCategory(Notification.CATEGORY_CALL).setOngoing(true).setContentIntent(open).build();
    boolean microphone=intent!=null && intent.getBooleanExtra("microphone",false);
    try {
      if(Build.VERSION.SDK_INT>=29)startForeground(4701,notification,microphone && Build.VERSION.SDK_INT>=30?ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE:ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
      else startForeground(4701,notification);
    } catch (RuntimeException error) {
      stopSelf();
      return START_NOT_STICKY;
    }
    handler.removeCallbacks(heartbeat);handler.post(heartbeat);
    return START_NOT_STICKY;
  }
  @Override public void onTaskRemoved(Intent rootIntent){HuddleCallModule.desiredActive=false;HuddleCallModule.taskRemoved();handler.removeCallbacksAndMessages(null);if(wakeLock!=null && wakeLock.isHeld())wakeLock.release();try{stopForeground(true);}catch(RuntimeException ignored){}stopSelf();super.onTaskRemoved(rootIntent);}
  @Override public void onDestroy(){handler.removeCallbacksAndMessages(null);if(wakeLock!=null && wakeLock.isHeld())wakeLock.release();try{stopForeground(true);}catch(RuntimeException ignored){}super.onDestroy();}
  @Override public IBinder onBind(Intent intent){return null;}
}
`;
const moduleSource=fs.readFileSync(path.join(__dirname,'..','android/app/src/main/java/com/taskchat/huddle/HuddleCallModule.java'),'utf8');
const packageSource=`package com.taskchat.huddle;
import com.facebook.react.ReactPackage;
import com.facebook.react.bridge.*;
import com.facebook.react.uimanager.ViewManager;
import java.util.*;
public final class HuddleCallPackage implements ReactPackage {
  public List<NativeModule> createNativeModules(ReactApplicationContext react){return Collections.<NativeModule>singletonList(new HuddleCallModule(react));}
  public List<ViewManager> createViewManagers(ReactApplicationContext react){return Collections.emptyList();}
}
`;

const notificationIcon=`<vector xmlns:android="http://schemas.android.com/apk/res/android"
    android:width="24dp"
    android:height="24dp"
    android:viewportWidth="24"
    android:viewportHeight="24"
    android:tint="#FFFFFF">
  <path
      android:fillColor="#FFFFFFFF"
      android:pathData="M21,3H3C1.9,3 1,3.9 1,5v14c0,1.1 0.9,2 2,2h18c1.1,0 2,-0.9 2,-2V5C23,3.9 22.1,3 21,3zM21,19H3V5h18V19zM10,15l5,-3 -5,-3V15z"/>
</vector>
`;

function registerPackage(contents,language){
  if(!contents.includes('com.taskchat.huddle.HuddleCallPackage')){
    if(language==='kt' && contents.includes('PackageList(this).packages.apply {'))contents=contents.replace('PackageList(this).packages.apply {','PackageList(this).packages.apply {\n              add(com.taskchat.huddle.HuddleCallPackage())');
    else {
      const java=/((?:List<ReactPackage>|var) packages = new PackageList\(this\).getPackages\(\);)/;
      if(language==='java' && java.test(contents))contents=contents.replace(java,'$1\n        packages.add(new com.taskchat.huddle.HuddleCallPackage());');
      else throw new Error('Could not register TaskChat Huddle lifetime service in MainApplication.');
    }
  }
  if(!contents.includes('enableMediaProjectionService')){
    if(language==='kt' && contents.includes('super.onCreate()'))contents=contents.replace('super.onCreate()','super.onCreate()\n    com.oney.WebRTCModule.WebRTCModuleOptions.getInstance().enableMediaProjectionService = true');
    else if(language==='java' && contents.includes('super.onCreate();'))contents=contents.replace('super.onCreate();','super.onCreate();\n    com.oney.WebRTCModule.WebRTCModuleOptions.getInstance().enableMediaProjectionService = true;');
  }
  return contents;
}
function withHuddleCalling(config){
  config=AndroidConfig.Permissions.withPermissions(config,['android.permission.FOREGROUND_SERVICE','android.permission.FOREGROUND_SERVICE_MICROPHONE','android.permission.FOREGROUND_SERVICE_MEDIA_PLAYBACK','android.permission.FOREGROUND_SERVICE_MEDIA_PROJECTION','android.permission.WAKE_LOCK']);
  config=withAndroidManifest(config,mod=>{
    const app=AndroidConfig.Manifest.getMainApplicationOrThrow(mod.modResults);
    app.service=app.service || [];
    if(!app.service.some(item=>item.$['android:name']==='com.taskchat.huddle.HuddleCallService'))app.service.push({$:{'android:name':'com.taskchat.huddle.HuddleCallService','android:exported':'false','android:stopWithTask':'true','android:foregroundServiceType':'microphone|mediaPlayback'}});
    return mod;
  });
  config=withMainApplication(config,mod=>{mod.modResults.contents=registerPackage(mod.modResults.contents,mod.modResults.language);return mod;});
  return withDangerousMod(config,['android',async mod=>{
    const directory=path.join(mod.modRequest.platformProjectRoot,'app/src/main/java/com/taskchat/huddle');fs.mkdirSync(directory,{recursive:true});
    for(const [name,contents] of Object.entries({'HuddleCallService.java':service,'HuddleCallModule.java':moduleSource,'HuddleCallPackage.java':packageSource}))fs.writeFileSync(path.join(directory,name),contents);
    const drawableDir=path.join(mod.modRequest.platformProjectRoot,'app/src/main/res/drawable');fs.mkdirSync(drawableDir,{recursive:true});
    const iconPath=path.join(drawableDir,'ic_notification.xml');
    if(!fs.existsSync(iconPath))fs.writeFileSync(iconPath,notificationIcon);
    return mod;
  }]);
}
module.exports=createRunOncePlugin(withHuddleCalling,'taskchat-huddle-calling','1.0.0');
module.exports.registerPackage=registerPackage;
